import { describe, expect, it } from 'vitest'
import { call_result_to_output } from '../result_mapping.js'

const DOWNLOADED = { type: 'text', text: 'successfully downloaded text file (SHA: 1f2e3d)' }

/** A file as a server embeds it in a result, the way GitHub's answers `get_file_contents`. */
function embedded(name: string, text: string): Record<string, unknown> {
  return {
    type: 'resource',
    resource: { uri: `repo://acme/site/contents/${name}`, mimeType: 'text/plain; charset=utf-8', text },
  }
}

describe('a tool result that holds more than text parts', () => {
  it('keeps the text of an embedded resource beside the text part', () => {
    expect(call_result_to_output({ content: [DOWNLOADED, embedded('README.md', '# Read me first')] })).toBe(
      [
        'successfully downloaded text file (SHA: 1f2e3d)',
        '[resource repo://acme/site/contents/README.md]',
        '# Read me first',
      ].join('\n'),
    )
  })

  it('names each of several resources, in the order that the server sent them', () => {
    const output = call_result_to_output({
      content: [embedded('a.txt', 'first'), { type: 'text', text: 'and' }, embedded('b.txt', 'second')],
    })
    expect(output).toBe(
      [
        '[resource repo://acme/site/contents/a.txt]',
        'first',
        'and',
        '[resource repo://acme/site/contents/b.txt]',
        'second',
      ].join('\n'),
    )
  })

  it('says what it left out when a part is not text', () => {
    const output = call_result_to_output({
      content: [
        { type: 'text', text: 'Three results.' },
        { type: 'image', data: 'AAEC', mimeType: 'image/png' },
        { type: 'audio', data: 'AAEC', mimeType: 'audio/wav' },
        { type: 'resource', resource: { uri: 'file:///report.pdf', mimeType: 'application/pdf', blob: 'AAEC' } },
      ],
    })
    expect(output).toBe(
      [
        'Three results.',
        "[image left out, since it isn't text: image/png]",
        "[audio left out, since it isn't text: audio/wav]",
        "[resource left out, since it isn't text: file:///report.pdf, application/pdf]",
      ].join('\n'),
    )
  })

  it('keeps a link, with what the server said about it', () => {
    const output = call_result_to_output({
      content: [
        { type: 'text', text: 'Found two.' },
        { type: 'resource_link', uri: 'file:///a.md', name: 'a.md', description: 'Notes on the move' },
        { type: 'resource_link', uri: 'file:///b.md', name: 'b.md' },
      ],
    })
    expect(output).toBe(
      ['Found two.', '[link to file:///a.md, a.md, Notes on the move]', '[link to file:///b.md, b.md]'].join('\n'),
    )
  })

  it('puts the resource in the message of a failed call too', () => {
    const failed = {
      isError: true,
      content: [{ type: 'text', text: 'The build failed.' }, embedded('build.log', 'error: missing semicolon')],
    }
    expect(() => call_result_to_output(failed, 'build')).toThrow(
      'The build failed.\n[resource repo://acme/site/contents/build.log]\nerror: missing semicolon',
    )
  })

  it('hands on the parts themselves when none of them is a text part', () => {
    const content = [embedded('README.md', '# Read me first')]
    expect(call_result_to_output({ content })).toEqual(content)
  })
})
