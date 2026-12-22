import { readFileSync, writeFileSync } from 'node:fs';
import { reviewed_levels } from './stability.ts';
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

const path = 'docs/compatibility.md';
const guide = readFileSync(path, 'utf8');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const exports_by_level = [];
for (const [key, entry] of Object.entries(pkg.exports)) {
  const entry_name = key.replace('.', 'fascicle');
  const levels = reviewed_levels(guide, entry_name, exported_names(entry.types));
  exports_by_level.push('## ' + code(entry_name));
  for (const [level, names] of levels) {
    if (names.length) exports_by_level.push('### ' + level + '\n\n' + names.map(code).join(', '));
  }
}
const doc = `# Compatibility

The compatibility check compares every export with the lists below. When you
add an export, put its name under one stability level here. Run \`pnpm build\`
and then \`pnpm compatibility --write\` to sort the lists and refresh the table
from the provider registry.

## Provider Capabilities

These are the features the adapter declares. Individual models vary. A
declaration alone leaves live support unverified. See the
[release checks](./reliability.md#know-which-providers-have-been-tried)
for the evidence to collect before changing a default.

| Provider | Transport | Default | Declared features |
| --- | --- | --- | --- |
${rows.join('\n')}

## Stability Levels

Pin an exact version until Fascicle reaches 1.0. From 1.0 on, the following
rules apply to each name, including the types you import with it.

- **Stable.** If we replace an API we'll publish a migration guide and keep
  the old API for at least one minor release after we deprecate it. Only a
  major release can remove it or break a supported use.
- **Stabilizing.** A breaking change needs a compatibility test and a migration
  note. Check the notes before you upgrade a store or change providers.
- **Experimental.** A minor release can change the contract. We'll describe
  the change in the changelog.

${exports_by_level.join('\n\n')}
`;
if (process.argv.includes('--write')) writeFileSync(path, doc);
else if (guide !== doc) throw new Error('Review changed exports and transports with pnpm compatibility --write');
