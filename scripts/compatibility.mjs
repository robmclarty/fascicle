import { readFileSync, writeFileSync } from 'node:fs';
import { inventory } from './provider-inventory.mjs';

const rows = inventory.map(({ name, kind, preferred, supported }) =>
  `| ${code(name)} | ${code(kind)} | ${preferred ? 'yes' : 'no'} | ${supported.map(code).join(', ')} |`);

function code(name) {
  return '\u0060' + name + '\u0060';
}

// The declarations that the build emits use named declarations and export lists.
function exported_names(path) {
  const source = readFileSync(path, 'utf8');
  const names = new Set();
  for (const match of source.matchAll(/^export (?:declare )?(?:function|const|class|interface|type|enum|let|var) (\w+)/gm)) names.add(match[1]);
  for (const match of source.matchAll(/^export (?:type )?\{([^}]*)\}/gm)) {
    for (const entry of match[1].split(',')) {
      const name = entry.trim().split(/\s+/).at(-1);
      if (name) names.add(name);
    }
  }
  if (!names.size) throw new Error('No exports found in ' + path);
  return [...names].sort();
}

const stable = new Set(['Step', 'StepFn', 'StepInput', 'StepOutput', 'RunContext', 'RunOptions', 'run', 'step', 'sequence', 'branch', 'parallel', 'map', 'retry', 'fallback', 'loop', 'pipe', 'timeout', 'describe']);
const experimental = /^(adversarial|tournament|ensemble|improve|learn|consensus|regression|bench)/i;
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const exports_by_level = [];
for (const [key, entry] of Object.entries(pkg.exports)) {
  const levels = { Stable: [], Stabilizing: [], Experimental: [] };
  for (const name of exported_names(entry.types)) {
    if (key === '.' && stable.has(name)) levels.Stable.push(name);
    else if (key === '.' ? !experimental.test(name) : ['./adapters', './testing'].includes(key)) levels.Stabilizing.push(name);
    else levels.Experimental.push(name);
  }
  exports_by_level.push('## ' + code(key.replace('.', 'fascicle')));
  for (const [level, names] of Object.entries(levels)) {
    if (names.length) exports_by_level.push('### ' + level + '\n\n' + names.map(code).join(', '));
  }
}
const doc = `# Compatibility

This inventory comes from the built declarations and the provider registry.
Run \`pnpm build\` and then \`pnpm compatibility --write\` to update it. Review
the classification of each new export before committing the change.

## Provider Capabilities

These are the features the adapter declares. Individual models vary. A
declaration alone leaves live support unverified. See the
[release checks](./reliability.md#know-which-providers-have-been-tried)
for the evidence to collect before changing a default.

| Provider | Transport | Default | Declared features |
| --- | --- | --- | --- |
${rows.join('\n')}

## Stability Levels

These levels are proposed for 1.0. Pin an exact version while Fascicle is
pre-1.0. A stable export gets a migration guide and at least one minor
release of deprecation before removal in a major release. Stabilizing
exports need compatibility tests and migration notes for breaking changes.
Experimental exports can change in a minor release with a changelog entry.

${exports_by_level.join('\n\n')}
`;
const path = 'docs/compatibility.md';
if (process.argv.includes('--write')) writeFileSync(path, doc);
else if (readFileSync(path, 'utf8') !== doc) throw new Error('Review changed exports and transports with pnpm compatibility --write');
