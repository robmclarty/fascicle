import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const consumer = `
function equal(a: unknown, b: unknown) { if (a !== b) throw Error(String(a)) }
import { create_engine, run, sequence, step } from 'fascicle'
const flow = sequence([step('add', (n: number) => n + 1), step('double', (n: number) => n * 2)])
equal(await run(flow, 1), 4)
globalThis.fetch = async () => Response.json({
  type: 'message', id: 'fixture', role: 'assistant', stop_reason: 'end_turn',
  content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 },
})
const engine = create_engine({ providers: { anthropic: { api_key: 'fixture' } } })
try {
  equal((await engine.generate({ model: 'claude-sonnet-5', prompt: 'go' })).content, 'ok')
} finally {
  await engine.dispose()
}
`;

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const { name, version } = read('package.json');
const tarball = resolve(process.argv[2]);
const cwd = mkdtempSync(join(tmpdir(), 'fascicle-consumer-'));
try {
  const pkg = join(cwd, 'node_modules', name);
  mkdirSync(pkg, { recursive: true });
  execFileSync('tar', ['-xzf', tarball, '--strip-components=1', '-C', pkg]);
  const packed = read(join(pkg, 'package.json'));
  assert.equal(packed.name, name);
  assert.equal(packed.version, version);
  // The project has no dependency on Node declarations or optional peers.
  writeFileSync(join(cwd, 'main.mts'), consumer);
  execFileSync(resolve('node_modules/.bin/tsc'), [
    '--strict', '--noEmit', '--target', 'es2024', '--module', 'nodenext', 'main.mts',
  ], { cwd, stdio: 'inherit' });
  execFileSync(process.execPath, ['main.mts'], { cwd, stdio: 'inherit' });
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

const sha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex');
if (process.argv.includes('--release')) {
  const report = read('.check/summary.json');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(report.git.head, commit);
  assert.equal(commit, process.env.GITHUB_SHA ?? commit);
  assert.equal(report.ok, true);
  // The publish job runs the audit on its own, and mutation testing runs before the tag.
  const elsewhere = ['security', 'mutation'];
  const required = Object.keys(read('checkride.config.json').checks).filter((key) => !elsewhere.includes(key));
  for (const slot of required) {
    assert.ok(report.checks.some((c) => c.name === slot && c.ok && c.exit_code === 0), 'missing check ' + slot);
  }
  if (process.env.GITHUB_REF_TYPE === 'tag') assert.equal(process.env.GITHUB_REF_NAME, 'v' + version);
  const tests = read('.check/test.json');
  const skipped = tests.testResults.flatMap((suite) => suite.assertionResults)
    .filter((test) => test.status !== 'passed').map((test) => test.fullName);
  const lookouts = readFileSync('.check/lookouts.stdout.txt', 'utf8');
  writeFileSync('.check/release.json', JSON.stringify({ commit, version, sha256, skipped, lookouts, report }, null, 2));
}
console.log(sha256);
