// After pnpm build, run node bench/reliability.mjs [soak-seconds] > samples.jsonl.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpus, platform } from 'node:os';
import { setImmediate as yield_turn, setTimeout as wait } from 'node:timers/promises';
import { checkpoint, durable, gate, map, model_step, run, sequence, step } from 'fascicle';
import { memory_store } from 'fascicle/adapters';
import { make_stub_engine } from 'fascicle/testing';

const seconds = Number(process.argv[2] ?? 0);
assert(Number.isFinite(seconds) && seconds >= 0);
const quiet = { install_signal_handlers: false };
const engine = make_stub_engine([{ prefix: '', content: 'draft' }]);
const draft = model_step({ engine, model: 'stub', id: 'draft' });
const print = (row) => console.log(JSON.stringify(row));
const version = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const dirty = Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim());
print({ version, dirty, node: process.version, platform: platform(), cpu: cpus()[0]?.model, seconds, argv: process.argv });

async function measure(name, operation, samples = 30) {
  const ms = [];
  let peak = 0;
  await operation();
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    await operation();
    ms.push(performance.now() - start);
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  const sorted = ms.toSorted((a, b) => a - b);
  const percentile = (p) => sorted[Math.ceil(samples * p) - 1];
  print({ name, ms, median_ms: percentile(.5), p95_ms: percentile(.95),
    per_second: samples * 1000 / ms.reduce((a, b) => a + b), peak_rss: peak });
}

function counted_store() {
  const base = memory_store();
  const counts = { reads: 0, writes: 0, conflicts: 0, bytes: 0, max_record: 0, claims: 0 };
  const leases = new Set();
  const wrap = (inner, path) => {
    return {
      ...inner,
      scope: (id) => wrap(inner.scope(id), [...path, id]),
      claim: async (key, owner, ttl) => {
        counts.claims++;
        const held = await inner.claim(key, owner, ttl);
        if (held) leases.add(JSON.stringify([...path, key]));
        return held;
      },
      release: async (key, owner) => {
        await inner.release(key, owner);
        leases.delete(JSON.stringify([...path, key]));
      },
      clear: async () => {
        await inner.clear();
        leases.delete(JSON.stringify([...path, 'lease']));
      },
      get: (key) => { counts.reads++; return inner.get(key); },
      set: (key, value) => {
        counts.bytes += Buffer.byteLength(JSON.stringify(value));
        counts.writes++;
        return inner.set(key, value);
      },
      get_versioned: (key) => { counts.reads++; return inner.get_versioned(key); },
      set_if: async (key, value, expected) => {
        const bytes = Buffer.byteLength(JSON.stringify(value));
        counts.bytes += bytes;
        counts.writes++;
        if (key === 'record') counts.max_record = Math.max(counts.max_record, bytes);
        const ok = await inner.set_if(key, value, expected);
        if (!ok) counts.conflicts++;
        return ok;
      },
    };
  };
  return { scope: (id) => wrap(base.scope(id), [id]), counts, leases, dump: base.dump };
}

async function batch(size, workers, shared) {
  const store = counted_store();
  const runs = durable({ store });
  const flow = sequence([
    ...Array.from({ length: size }, (_, i) => checkpoint(draft, { key: 'draft' + i })),
    gate(step('show', (s) => s), { id: 'approve' }),
  ]);
  const ids = Array.from({ length: workers }, (_, i) => shared ? 'one' : String(i));
  const start = performance.now();
  const states = await Promise.all(ids.map((id) => runs.start(id, flow, 'topic', quiet)));
  const waiting = performance.now();
  const jobs = [...new Set(ids)];
  assert.equal(states.filter((s) => s.kind === 'suspended').length, jobs.length);
  const outputs = await Promise.all(jobs.map((id) => runs.resume(id, flow, { approve: true }, quiet)));
  const done = performance.now();
  assert(outputs.every((s) => s.kind === 'done' && s.output === 'draft'));
  assert.equal(store.leases.size, 0);
  for (const id of jobs) {
    assert(await runs.delete(id));
    assert.equal(await runs.get(id), undefined);
  }
  const leftover = Object.keys(store.dump()).length;
  assert.equal(leftover, 0);
  assert.equal(store.leases.size, 0);
  return { size, workers, shared, start_ms: waiting - start, resume_ms: done - waiting,
    busy: workers - jobs.length, leases: store.leases.size, leftover, ...store.counts };
}

const chain = sequence([draft, draft, draft]);
const items = map({ items: () => Array(32).fill('topic'), do: draft, concurrency: 4 });
for (let pass = 0; pass < 3; pass++) {
  let dropped = 0;
  await measure('sequence', () => run(chain, 'topic', quiet));
  await measure('map', () => run(items, null, quiet));
  await measure('slow reader', async () => {
    const { events, result } = run.stream(items, null, quiet);
    for await (const event of events) {
      if (event.kind === 'events_dropped') dropped += event.count;
      await yield_turn();
    }
    await result;
  }, 5);
  print({ pass, dropped });
  for (const size of [1, 10, 100]) {
    for (const workers of [1, 16]) print({ pass, ...await batch(size, workers, false) });
    print({ pass, ...await batch(size, 16, true) });
  }
}
const until = performance.now() + seconds * 1000;
while (performance.now() < until) {
  await assert.rejects(run(chain, 'topic', { ...quiet, abort: AbortSignal.abort() }));
  const stats = await batch(10, 16, false);
  await wait(100);
  print({ time: Date.now(), ...stats, ...process.memoryUsage(), handles: process.getActiveResourcesInfo() });
}
await engine.dispose();
