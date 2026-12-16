import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { create_engine } from 'fascicle';
import { z } from 'zod';
import { inventory } from './provider-inventory.mjs';

let configs;
try {
  configs = JSON.parse(process.env.FASCICLE_PROBES || '{}');
  assert(configs && typeof configs === 'object' && !Array.isArray(configs));
} catch {
  throw new Error('Set FASCICLE_PROBES to a JSON object keyed by provider/transport');
}
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
const evidence = GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : 'local';
const rows = [];
const date = new Date().toISOString();
const history = '.check/live-success.json';
const successes = existsSync(history) ? JSON.parse(readFileSync(history, 'utf8')) : {};
const release = process.argv.includes('--changed-defaults');

// Compare the candidate to the last release even when this commit has its own tag.
function prior_defaults() {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const candidate = 'v' + JSON.parse(readFileSync('package.json', 'utf8')).version;
  const exclude = process.env.GITHUB_ACTIONS === 'true' ? ['--exclude', candidate] : [];
  const tag = git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', ...exclude, 'HEAD');
  if (tag === 'v0.22.0') {
    return { anthropic: 'native', openai: 'ai_sdk', google: 'ai_sdk', ollama: 'native',
      lmstudio: 'native', openrouter: 'native', bedrock: 'ai_sdk', claude_cli: 'external' };
  }
  const table = git('show', tag + ':docs/compatibility.md');
  const pairs = [...table.matchAll(/^\| `(\w+)` \| `(\w+)` \| yes \|/gm)];
  assert(pairs.length > 0, 'Missing provider defaults at ' + tag);
  return Object.fromEntries(pairs.map(([, name, kind]) => [name, kind]));
}
const previous = release ? prior_defaults() : {};
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function exercise(engine, config, row) {
  let remaining = config.turns;
  async function check(name, turns, probe) {
    if (row.results[name] === 'unsupported' || remaining < turns) return;
    remaining -= turns;
    try {
      const generate = (options) => engine.generate({
        model: config.model, max_steps: turns, max_tokens: 256, schema_repair_attempts: 0,
        turn_timeout_ms: 30000, retry: { max_attempts: 1, initial_delay_ms: 0, max_delay_ms: 0, retry_on: [] },
        ...options,
      });
      const verified = await probe(generate);
      row.results[name] = verified === false ? 'unverified' : 'pass';
    } catch {
      row.results[name] = 'fail';
    }
  }
  await check('text', 1, async (generate) => {
    const result = await generate({ prompt: 'Reply with the word ok.' });
    assert.match(result.content.trim(), /^ok[.!]?$/i);
    row.results.usage = result.usage.output_tokens > 0 ? 'pass' : 'unverified';
    if (result.cost) row.results.cost = Number.isFinite(result.cost.total_usd) ? 'pass' : 'fail';
  });
  await check('streaming', 1, async (generate) => {
    let text = '';
    const result = await generate({ prompt: 'Reply with the word hi.', on_chunk: (chunk) => {
      if (chunk.kind === 'text') text += chunk.text;
    } });
    assert(text && text === result.content);
  });
  await check('schema', 1, async (generate) => {
    const result = await generate({ prompt: 'Set ok to true.', schema: z.object({ ok: z.boolean() }) });
    assert.equal(result.content.ok, true);
  });
  await check('tools', 2, async (generate) => {
    let calls = 0;
    const result = await generate({
      prompt: 'Call lookup once, then reply with the value it returns.',
      tools: [{ name: 'lookup', description: 'Return the value', input_schema: z.object({}),
        execute: () => { calls++; return 'cobalt'; } }],
    });
    assert.equal(calls, 1);
    assert.equal(result.steps.length, 2);
    assert.match(result.content, /cobalt/i);
  });
  await check('image_input', 1, async (generate) => {
    const result = await generate({ messages: [{ role: 'user', content: [
      { type: 'image', image: pixel, media_type: 'image/png' },
      { type: 'text', text: 'Is this pixel black or white?' },
    ] }] });
    assert.match(result.content, /black/i);
  });
  await check('reasoning', 1, async (generate) => {
    let observed = false;
    const result = await generate({ prompt: 'Reply only with the product of 17 and 23.', effort: 'low',
      on_chunk: (chunk) => { if (chunk.kind === 'reasoning' && chunk.text) observed = true; } });
    assert.match(result.content, /391/);
    return observed || result.usage.reasoning_tokens > 0;
  });
  await check('cancel', 1, async (generate) => {
    const ctl = new AbortController();
    await assert.rejects(generate({ prompt: 'Count from one to ten.', abort: ctl.signal,
      on_chunk: () => ctl.abort() }), { kind: 'aborted_error' });
    assert(ctl.signal.aborted);
  });
}

for (const { name, kind, preferred, supported } of inventory) {
  if (release && (!preferred || previous[name] === kind)) continue;
  const id = name + '/' + kind;
  const config = configs[id];
  const results = Object.fromEntries(['text', 'streaming', 'schema', 'tools', 'image_input', 'reasoning', 'cancel', 'usage', 'cost']
    .map((feature) => [feature, supported.includes(feature) || ['cancel', 'usage', 'cost'].includes(feature) ? 'unverified' : 'unsupported']));
  const row = { id, model: config?.model, runtime: config?.runtime, results, last_success: successes[id] ?? {} };
  rows.push(row);
  // A subprocess needs its own opt-in harness and budget.
  if (kind === 'external' || !config?.model || !Number.isSafeInteger(config.turns) ||
      config.turns < 1 || config.turns > 8 || config.spend_cap_confirmed !== true) continue;
  let engine;
  try {
    engine = create_engine({ providers: { [name]: { ...config.init, transport: kind } } });
    await exercise(engine, config, row);
  } catch {
    row.results.setup = 'fail';
  } finally {
    await engine?.dispose();
  }
}
mkdirSync('.check', { recursive: true });
for (const { id, model, runtime, results, last_success } of rows) {
  for (const [name, status] of Object.entries(results)) {
    if (status === 'pass') last_success[name] = { model, runtime, date, commit, evidence };
    if (status === 'fail' || (release && status === 'unverified' && name !== 'cost')) process.exitCode = 1;
  }
  successes[id] = last_success;
  console.log(id, Object.entries(results).map(([name, status]) => name + '=' + status).join(' '));
}
writeFileSync('.check/live.json', JSON.stringify({ commit, evidence, date, rows }, null, 2));
if (process.env.GITHUB_ACTIONS === 'true') writeFileSync(history, JSON.stringify(successes, null, 2));
