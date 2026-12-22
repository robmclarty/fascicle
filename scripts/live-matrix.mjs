import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { create_engine } from 'fascicle';
import { exercise, watch_schema } from '../test/live/provider_probes.ts';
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
for (const { name, kind, preferred, supported } of inventory) {
  if (release && (!preferred || previous[name] === kind)) continue;
  const id = name + '/' + kind;
  const config = configs[id];
  const results = Object.fromEntries(['text', 'streaming', 'schema', 'tools', 'image_input', 'reasoning', 'structured_output', 'cancel', 'usage', 'cost']
    .map((feature) => [feature, supported.includes(feature) || ['cancel', 'usage', 'cost'].includes(feature) ? 'unverified' : 'unsupported']));
  const row = { id, model: config?.model, runtime: config?.runtime, results, last_success: successes[id] ?? {} };
  rows.push(row);
  // A subprocess needs its own opt-in harness and budget.
  if (kind === 'external' || !config?.model || !Number.isSafeInteger(config.turns) ||
      config.turns < 1 || config.turns > 8 || config.spend_cap_confirmed !== true) continue;
  let engine;
  try {
    const wire = watch_schema(fetch);
    const init = { ...config.init, transport: kind };
    if (supported.includes('structured_output')) init.fetch = wire.fetch;
    engine = create_engine({ providers: { [name]: init } });
    await exercise(engine, config, results);
    if (wire.sent()) results.structured_output = results.schema;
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
