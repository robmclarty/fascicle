const LEVELS = ['Stable', 'Stabilizing', 'Experimental'] as const

/** Every name has to appear once under its own package entry in the compatibility guide. */
export function reviewed_levels(guide: string, entry: string, names: readonly string[]) {
  const heading = '`' + entry + '`\n'
  const [section, extra] = guide.split(/^## /m).filter((part) => part.startsWith(heading))
  if (!section || extra !== undefined) throw new Error('Expected one section for ' + entry)
  const unseen = new Set(names)
  const levels = new Map<string, string[]>()
  for (const block of section.split(/^### /m).slice(1)) {
    const [level, ...body] = block.split('\n')
    if (!level || !LEVELS.some((value) => value === level) || levels.has(level)) {
      throw new Error('Unknown or repeated stability level for ' + entry + ': ' + level)
    }
    const listed = Array.from(body.join('\n').matchAll(/`([^`]+)`/g), (match) => match[1] ?? '')
    for (const name of listed) {
      if (!unseen.delete(name)) throw new Error(entry + ' has a removed or repeated export: ' + name)
    }
    levels.set(level, listed.sort())
  }
  if (unseen.size) throw new Error('Classify these exports of ' + entry + ' in docs/compatibility.md: ' + [...unseen].join(', '))
  return levels
}
