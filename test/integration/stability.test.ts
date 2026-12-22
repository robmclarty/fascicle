import { expect, it } from 'vitest'
import { reviewed_levels } from '../../scripts/stability.js'

const guide = [
  '## `fascicle`', '### Stable', '`step`, `run`',
  '## `fascicle/mcp`', '### Experimental', '`serve_flow`',
].join('\n')

it('keeps the reviewed levels of each entry point and sorts its exports', () => {
  expect(reviewed_levels(guide, 'fascicle', ['step', 'run'])).toEqual(new Map([['Stable', ['run', 'step']]]))
  expect(reviewed_levels(guide, 'fascicle/mcp', ['serve_flow']).get('Experimental')).toEqual(['serve_flow'])
})

it('requires a separate decision for each new export, even if another entry already exports it', () => {
  expect(() => reviewed_levels(guide, 'fascicle', ['step', 'run', 'serve_flow'])).toThrow(/Classify.*serve_flow/)
  expect(() => reviewed_levels(guide, 'fascicle/api', ['run'])).toThrow(/one section/)
})

it('rejects stale names, duplicate names and unknown levels', () => {
  const check = (text: string) => reviewed_levels(text, 'fascicle', ['step', 'run'])
  expect(() => check(guide.replace('`run`', '`old`'))).toThrow(/removed.*old/)
  expect(() => check(guide.replace('`run`', '`step`'))).toThrow(/repeated.*step/)
  expect(() => check(guide.replace('Stable', 'Pending'))).toThrow(/Pending/)
})
