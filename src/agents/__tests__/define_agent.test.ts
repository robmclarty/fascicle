import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aborted_error, run } from '#core'
import type { RunContext } from '#core'
import { create_engine } from '#engine'
import type { Engine, GenerateOptions, GenerateResult } from '#engine'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { define_agent } from '../define_agent.js'
import { recording_logger } from '../../../test/fixtures/trajectory.js'
import { remove_signal_listeners } from '../../../test/fixtures/signal_listeners.js'

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type CapturedCall = {
  readonly opts: GenerateOptions<unknown>
}

function make_mock_engine(
  canned: unknown,
  provider = 'mock',
  model_id = 'x',
): {
  engine: Engine
  calls: CapturedCall[]
} {
  const calls: CapturedCall[] = []
  const engine: Engine = {
    generate: async <t = string>(opts: GenerateOptions<t>): Promise<GenerateResult<t>> => {
      calls.push({ opts: opts })
      return {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        content: canned as t,
        tool_calls: [],
        steps: [],
        usage: { input_tokens: 7, output_tokens: 11 },
        finish_reason: 'stop',
        model_resolved: { provider, model_id },
      }
    },
    register_price: () => {},
    resolve_price: () => undefined,
    list_prices: () => ({}),
    with_providers: () => { throw new Error("stub engine does not support with_providers") },
    dispose: async () => {},
  }
  return { engine, calls }
}

async function with_tmp_md(
  body: string,
  fn: (path: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'define-agent-'))
  const path = join(dir, 'prompt.md')
  await writeFile(path, body)
  try {
    await fn(path)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Run a fresh agent on a context whose signal was aborted with `reason`, and
 * return what it threw with the number of engine calls it made.
 */
async function run_pre_aborted(reason: unknown): Promise<{ err: unknown; calls: number }> {
  let outcome: { err: unknown; calls: number } = { err: undefined, calls: -1 }
  await with_tmp_md('Body.', async (path) => {
    const { engine, calls } = make_mock_engine('ok')
    const agent = define_agent({ md_path: path, schema: z.string(), engine })
    const { logger } = recording_logger()
    const controller = new AbortController()
    controller.abort(reason)
    const ctx: RunContext = {
      run_id: 'r1',
      trajectory: logger,
      state: new Map(),
      abort: controller.signal,
      emit: () => {},
      on_cleanup: () => {},
      call: () => {
        throw new Error('bare ctx does not dispatch')
      },
      streaming: false,
    }
    let err: unknown
    try {
      await agent.run({}, ctx)
    } catch (e) {
      err = e
    }
    outcome = { err, calls: calls.length }
  })
  return outcome
}

describe('define_agent', () => {
  afterEach(remove_signal_listeners)

  it('parses frontmatter and substitutes {{name}} placeholders into the user prompt', async () => {
    await with_tmp_md(
      [
        '---',
        'name: greeter',
        'description: greets',
        'model: gpt-test',
        'temperature: 0.25',
        '---',
        '',
        'Say hi to {{who}} about {{topic}}.',
      ].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ greeting: 'hi' })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ greeting: z.string() }),
          engine,
        })
      
        expect(agent.id).toBe('greeter')
      
        const result = await run(
          agent,
          { who: 'world', topic: 'launch' },
          { install_signal_handlers: false },
        )
        expect(result).toEqual({ greeting: 'hi' })
        expect(calls.length).toBe(1)
        expect(calls[0]?.opts.prompt).toBe('Say hi to world about launch.')
        expect(calls[0]?.opts.system).toBeUndefined()
        expect(calls[0]?.opts.model).toBe('gpt-test')
        expect(calls[0]?.opts.temperature).toBe(0.25)
        expect(calls[0]?.opts.schema).toBeDefined()
        expect(calls[0]?.opts.abort).toBeInstanceOf(AbortSignal)
        expect(calls[0]?.opts.trajectory).toBeDefined()
      },
    )
  })

  it('leaves placeholders unmatched when the input field is missing or non-string', async () => {
    await with_tmp_md(
      [
        '---',
        'name: keep',
        '---',
        '',
        'a={{a}} b={{b}} c={{c}}',
      ].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, { a: 'x', b: 42 }, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('a=x b={{b}} c={{c}}')
      },
    )
  })

  it('build_prompt returning a string overrides body and treats body as system', async () => {
    await with_tmp_md(
      [
        '---',
        'name: reviewer',
        '---',
        '',
        'You are a code reviewer.',
      ].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent<{ diff: string }, { ok: boolean }>({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          build_prompt: (input) => `Diff:\n${input.diff}`,
        })
        await run(agent, { diff: '+++ a\n--- b' }, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('Diff:\n+++ a\n--- b')
        expect(calls[0]?.opts.system).toBe('You are a code reviewer.')
      },
    )
  })

  it('build_prompt returning { user, system } overrides both', async () => {
    await with_tmp_md(
      [
        '---',
        'name: r2',
        '---',
        '',
        'Default system.',
      ].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent<{ x: number }, { ok: boolean }>({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          build_prompt: () => ({ user: 'U', system: 'S' }),
        })
        await run(agent, { x: 1 }, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('U')
        expect(calls[0]?.opts.system).toBe('S')
      },
    )
  })

  it('build_prompt returning { user } without system falls back to body', async () => {
    await with_tmp_md(
      [
        '---',
        'name: r3',
        '---',
        '',
        'Body system.',
      ].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent<{ x: number }, { ok: boolean }>({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          build_prompt: () => ({ user: 'U' }),
        })
        await run(agent, { x: 1 }, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('U')
        expect(calls[0]?.opts.system).toBe('Body system.')
      },
    )
  })

  it('config.name overrides frontmatter name', async () => {
    await with_tmp_md(
      [
        '---',
        'name: from_md',
        '---',
        '',
        'body',
      ].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          name: 'override',
        })
        expect(agent.id).toBe('override')
      },
    )
  })

  it('rejects a prose frontmatter name when no id is given, and names the fix', async () => {
    await with_tmp_md(
      ['---', 'name: Change Triage', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        expect(() =>
          define_agent({ md_path: path, schema: z.object({ ok: z.boolean() }), engine }),
        ).toThrow(
          'define_agent: agent id "Change Triage" is not a valid identifier: ids are read back as property names, so use Change_Triage and pass config.id and leave the prose spelling in config.name',
        )
      },
    )
  })

  it('takes a prose name once config.id carries the identity', async () => {
    await with_tmp_md(
      ['---', 'name: Change Triage', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          id: 'change_triage',
        })
        expect(agent.id).toBe('change_triage')
        expect(agent.meta?.name).toBe('Change Triage')
      },
    )
  })

  it('leaves meta absent when the id and the display name agree', async () => {
    await with_tmp_md(['---', 'name: plain', '---', '', 'body'].join('\n'), async (path) => {
      const { engine } = make_mock_engine({ ok: true })
      const agent = define_agent({
        md_path: path,
        schema: z.object({ ok: z.boolean() }),
        engine,
      })
      expect(agent.id).toBe('plain')
      expect(agent.meta).toBeUndefined()
    })
  })

  it('carries the frontmatter description as step meta', async () => {
    await with_tmp_md(
      ['---', 'name: plain', 'description: answers questions', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        expect(agent.meta).toEqual({ description: 'answers questions' })
      },
    )
  })

  it('carries the description beside a display name that differs from the id', async () => {
    await with_tmp_md(
      ['---', 'name: Change Triage', 'description: sorts changes by risk', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          id: 'change_triage',
        })
        expect(agent.meta).toEqual({ name: 'Change Triage', description: 'sorts changes by risk' })
      },
    )
  })

  it('records both the id and the display name on agent.call', async () => {
    await with_tmp_md(
      ['---', 'name: Change Triage', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true }, 'anthropic', 'sonnet')
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          id: 'change_triage',
        })
        const { logger, events } = recording_logger()
        await run(agent, { ignored: true }, {
          trajectory: logger,
          install_signal_handlers: false,
        })
        const call = events.find((e) => e.kind === 'agent.call')
        expect(call?.['id']).toBe('change_triage')
        expect(call?.['name']).toBe('Change Triage')
      },
    )
  })

  it('records an agent.call trajectory event with name, model, and usage', async () => {
    await with_tmp_md(
      [
        '---',
        'name: traced',
        '---',
        '',
        'body',
      ].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true }, 'anthropic', 'sonnet')
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        const { logger, events } = recording_logger()
        await run(agent, { ignored: true }, {
          trajectory: logger,
          install_signal_handlers: false,
        })
        const call = events.find((e) => e.kind === 'agent.call')
        expect(call).toBeDefined()
        expect(call?.['name']).toBe('traced')
        expect(call?.['model']).toBe('anthropic:sonnet')
        expect(call?.['usage']).toEqual({ input_tokens: 7, output_tokens: 11 })
      },
    )
  })

  it('throws at factory time when frontmatter is malformed (missing close)', async () => {
    await with_tmp_md(
      [
        '---',
        'name: bad',
        '',
        'no close marker',
      ].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        expect(() =>
          define_agent({
            md_path: path,
            schema: z.object({ ok: z.boolean() }),
            engine,
          }),
        ).toThrow(/malformed frontmatter/)
      },
    )
  })

  it('throws at factory time when temperature is not numeric', async () => {
    await with_tmp_md(
      [
        '---',
        'name: bad',
        'temperature: hot',
        '---',
        '',
        'body',
      ].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        expect(() =>
          define_agent({
            md_path: path,
            schema: z.object({ ok: z.boolean() }),
            engine,
          }),
        ).toThrow(/temperature/)
      },
    )
  })

  it('accepts md_path as a URL constructed from import.meta.url', async () => {
    await with_tmp_md(
      [
        '---',
        'name: url_form',
        '---',
        '',
        'urls work too',
      ].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: new URL(`file://${path}`),
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('urls work too')
      },
    )
  })

  it('handles a markdown file with no frontmatter (whole file is body)', async () => {
    await with_tmp_md('hello world {{name}}', async (path) => {
      const { engine, calls } = make_mock_engine({ ok: true })
      const agent = define_agent({
        md_path: path,
        schema: z.object({ ok: z.boolean() }),
        engine,
      })
      expect(agent.id).toBe('agent')
      await run(agent, { name: 'thing' }, { install_signal_handlers: false })
      expect(calls[0]?.opts.prompt).toBe('hello world thing')
    })
  })

  it('unquotes double-quoted frontmatter values', async () => {
    await with_tmp_md(
      ['---', 'name: "Bot"', 'model: "m-1"', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        expect(agent.id).toBe('Bot')
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.model).toBe('m-1')
      },
    )
  })

  it('unquotes single-quoted frontmatter values', async () => {
    await with_tmp_md(
      ['---', "model: 'm-2'", '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.model).toBe('m-2')
      },
    )
  })

  it('treats an empty quote pair as an empty value, not the literal quotes', async () => {
    await with_tmp_md(
      ['---', 'model: ""', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.model).toBe('')
      },
    )
  })

  it('leaves a value with a single unmatched quote untouched', async () => {
    await with_tmp_md(
      ['---', 'model: "oops', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.model).toBe('"oops')
      },
    )
  })

  it('skips comment and whitespace-only lines inside frontmatter', async () => {
    await with_tmp_md(
      ['---', '# a comment', '   ', 'name: commented', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        expect(agent.id).toBe('commented')
      },
    )
  })

  it('trims surrounding whitespace from frontmatter lines', async () => {
    await with_tmp_md(
      ['---', '  name: padded  ', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        expect(agent.id).toBe('padded')
      },
    )
  })

  it('throws when a frontmatter line has no colon', async () => {
    await with_tmp_md(
      ['---', 'name: ok', 'garbage-no-colon', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        expect(() =>
          define_agent({
            md_path: path,
            schema: z.object({ ok: z.boolean() }),
            engine,
          }),
        ).toThrow(/malformed frontmatter line/)
      },
    )
  })

  it('does not parse --- that is not at the very start of the file', async () => {
    const content = ['preamble line', '---', 'name: should_not_parse', '---', 'tail'].join('\n')
    await with_tmp_md(content, async (path) => {
      const { engine, calls } = make_mock_engine({ ok: true })
      const agent = define_agent({
        md_path: path,
        schema: z.object({ ok: z.boolean() }),
        engine,
      })
      expect(agent.id).toBe('agent')
      await run(agent, {}, { install_signal_handlers: false })
      expect(calls[0]?.opts.prompt).toBe(content)
    })
  })

  it('matches an opening --- followed by trailing spaces before the newline', async () => {
    await with_tmp_md(
      ['---   ', 'name: spaced_open', '---', '', 'body'].join('\n'),
      async (path) => {
        const { engine } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        expect(agent.id).toBe('spaced_open')
      },
    )
  })

  it('requires the closing --- to occupy its whole line (a --- prefix with a colon is frontmatter)', async () => {
    await with_tmp_md(
      ['---', '---: ignored', 'name: after_dashes', '---', '', 'real body'].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        expect(agent.id).toBe('after_dashes')
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('real body')
      },
    )
  })

  it('does not treat a --- at the end of a value line as the closing marker', async () => {
    await with_tmp_md(
      ['---', 'model: a---', '---', '', 'real body'].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('real body')
        expect(calls[0]?.opts.model).toBe('a---')
      },
    )
  })

  it('parses a closing --- immediately followed by the body (no blank line)', async () => {
    await with_tmp_md(
      ['---', 'name: tight', '---', 'tight body'].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        expect(agent.id).toBe('tight')
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('tight body')
      },
    )
  })

  it('accepts md_path as a file:// string, not only a URL object', async () => {
    await with_tmp_md(
      ['---', 'name: str_url', '---', '', 'from string url'].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: `file://${path}`,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        expect(agent.id).toBe('str_url')
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('from string url')
      },
    )
  })

  it('returns the body unchanged when substituting against a null input', async () => {
    await with_tmp_md(
      ['---', 'name: nul', '---', '', 'hello {{x}}'].join('\n'),
      async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, null, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('hello {{x}}')
      },
    )
  })

  it('omits opts.system when the resolved system prompt is an empty string', async () => {
    await with_tmp_md(['---', 'name: empty_sys', '---', ''].join('\n'), async (path) => {
      const { engine, calls } = make_mock_engine({ ok: true })
      const agent = define_agent<{ x: number }, { ok: boolean }>({
        md_path: path,
        schema: z.object({ ok: z.boolean() }),
        engine,
        build_prompt: () => ({ user: 'U' }),
      })
      await run(agent, { x: 1 }, { install_signal_handlers: false })
      expect(calls[0]?.opts.prompt).toBe('U')
      expect('system' in (calls[0]?.opts ?? {})).toBe(false)
    })
  })

  it('does not set opts.model or opts.temperature when frontmatter omits them', async () => {
    await with_tmp_md(['---', 'name: minimal', '---', '', 'body'].join('\n'), async (path) => {
      const { engine, calls } = make_mock_engine({ ok: true })
      const agent = define_agent({
        md_path: path,
        schema: z.object({ ok: z.boolean() }),
        engine,
      })
      await run(agent, {}, { install_signal_handlers: false })
      expect('model' in (calls[0]?.opts ?? {})).toBe(false)
      expect('temperature' in (calls[0]?.opts ?? {})).toBe(false)
    })
  })

  it('threads ctx.abort into engine.generate so SIGINT cancels in-flight calls', async () => {
    await with_tmp_md(
      [
        '---',
        'name: cancellable',
        '---',
        '',
        'body',
      ].join('\n'),
      async (path) => {
        let abort_signal: AbortSignal | undefined
        const engine: Engine = {
          generate: async <t = string>(
            opts: GenerateOptions<t>,
          ): Promise<GenerateResult<t>> => {
            abort_signal = opts.abort
            await new Promise<void>((_resolve, reject) => {
              if (opts.abort?.aborted) {
                reject(new Error('aborted'))
                return
              }
              opts.abort?.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true },
              )
            })
            throw new Error('unreachable')
          },
          register_price: () => {},
          resolve_price: () => undefined,
          list_prices: () => ({}),
          with_providers: () => { throw new Error("stub engine does not support with_providers") },
          dispose: async () => {},
        }
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        const pending = run(agent, {})
        await wait(20)
        expect(abort_signal).toBeInstanceOf(AbortSignal)
        process.emit('SIGINT')
        await expect(pending).rejects.toBeInstanceOf(aborted_error)
      },
    )
  })

  describe('frontmatter quoting edges', () => {
    it('leaves mismatched quote pairs verbatim', async () => {
      await with_tmp_md(
        ['---', 'model: "x\'', '---', 'Body.'].join('\n'),
        async (path) => {
          const { engine, calls } = make_mock_engine('ok')
          const agent = define_agent({ md_path: path, schema: z.string(), engine })
          await run(agent, {}, { install_signal_handlers: false })
          expect(calls[0]?.opts.model).toBe('"x\'')
        },
      )
    })

    it('leaves a leading single quote with a double-quote tail verbatim', async () => {
      await with_tmp_md(
        ['---', "model: 'x\"", '---', 'Body.'].join('\n'),
        async (path) => {
          const { engine, calls } = make_mock_engine('ok')
          const agent = define_agent({ md_path: path, schema: z.string(), engine })
          await run(agent, {}, { install_signal_handlers: false })
          expect(calls[0]?.opts.model).toBe("'x\"")
        },
      )
    })

    it('leaves a value that is a single quote character alone', async () => {
      await with_tmp_md(
        ['---', "model: '", '---', 'Body.'].join('\n'),
        async (path) => {
          const { engine, calls } = make_mock_engine('ok')
          const agent = define_agent({ md_path: path, schema: z.string(), engine })
          await run(agent, {}, { install_signal_handlers: false })
          expect(calls[0]?.opts.model).toBe("'")
        },
      )
    })

    it('trims whitespace between the key and the colon', async () => {
      await with_tmp_md(
        ['---', 'name : trimmed_id', '---', 'Body.'].join('\n'),
        async (path) => {
          const { engine } = make_mock_engine('ok')
          const agent = define_agent({ md_path: path, schema: z.string(), engine })
          expect(agent.id).toBe('trimmed_id')
        },
      )
    })
  })

  describe('call-shaping config (model, schema_repair_attempts)', () => {
    const md_with_model = ['---', 'name: shaped', 'model: from-frontmatter', '---', '', 'body'].join('\n')
    const md_without_model = ['---', 'name: shaped', '---', '', 'body'].join('\n')

    it('config.model wins over frontmatter model', async () => {
      await with_tmp_md(md_with_model, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          model: 'from-config',
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.model).toBe('from-config')
      })
    })

    it('config.model applies when frontmatter has no model', async () => {
      await with_tmp_md(md_without_model, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          model: 'from-config',
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.model).toBe('from-config')
      })
    })

    it('frontmatter model remains the default when config omits one', async () => {
      await with_tmp_md(md_with_model, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.model).toBe('from-frontmatter')
      })
    })

    it('forwards schema_repair_attempts to engine.generate', async () => {
      await with_tmp_md(md_without_model, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          schema_repair_attempts: 2,
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.schema_repair_attempts).toBe(2)
      })
    })

    it('omits the schema_repair_attempts key entirely when unset', async () => {
      await with_tmp_md(md_without_model, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(Object.hasOwn(calls[0]?.opts ?? {}, 'schema_repair_attempts')).toBe(false)
      })
    })

    it('forwards schema_repair_attempts: 0 (falsy but set)', async () => {
      await with_tmp_md(md_without_model, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          schema_repair_attempts: 0,
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.schema_repair_attempts).toBe(0)
      })
    })
  })

  describe('caller-shaped knobs (provider, effort, temperature, max_tokens, top_p)', () => {
    const md_with_knobs = [
      '---',
      'name: knobs',
      'provider: fm-provider',
      'effort: high',
      'temperature: 0.5',
      'max_tokens: 2048',
      'top_p: 0.9',
      '---',
      '',
      'body',
    ].join('\n')
    const md_bare = ['---', 'name: knobs', '---', '', 'body'].join('\n')

    it('parses frontmatter knobs into the call, coercing the numeric ones', async () => {
      await with_tmp_md(md_with_knobs, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, {}, { install_signal_handlers: false })
        const opts = calls[0]?.opts
        expect(opts?.provider).toBe('fm-provider')
        expect(opts?.effort).toBe('high')
        // toBe against numbers also proves the frontmatter strings were coerced.
        expect(opts?.temperature).toBe(0.5)
        expect(opts?.max_tokens).toBe(2048)
        expect(opts?.top_p).toBe(0.9)
      })
    })

    it('code config wins over frontmatter for every knob', async () => {
      await with_tmp_md(md_with_knobs, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          provider: 'cfg-provider',
          effort: 'low',
          temperature: 0,
          max_tokens: 64,
          top_p: 0.1,
        })
        await run(agent, {}, { install_signal_handlers: false })
        const opts = calls[0]?.opts
        expect(opts?.provider).toBe('cfg-provider')
        expect(opts?.effort).toBe('low')
        // temperature: 0 is falsy but set; resolution must use ??, not ||.
        expect(opts?.temperature).toBe(0)
        expect(opts?.max_tokens).toBe(64)
        expect(opts?.top_p).toBe(0.1)
      })
    })

    it('config knobs apply when frontmatter has none', async () => {
      await with_tmp_md(md_bare, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          provider: 'cfg-provider',
          effort: 'max',
          temperature: 0.2,
          max_tokens: 512,
          top_p: 0.7,
        })
        await run(agent, {}, { install_signal_handlers: false })
        const opts = calls[0]?.opts
        expect(opts?.provider).toBe('cfg-provider')
        expect(opts?.effort).toBe('max')
        expect(opts?.temperature).toBe(0.2)
        expect(opts?.max_tokens).toBe(512)
        expect(opts?.top_p).toBe(0.7)
      })
    })

    it('forwards provider_options from code and ignores a frontmatter provider_options line', async () => {
      const md = [
        '---',
        'name: knobs',
        'provider_options: frontmatter-stays-flat',
        '---',
        '',
        'body',
      ].join('\n')
      await with_tmp_md(md, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const with_options = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          provider_options: { ollama: { think: 'high' } },
        })
        await run(with_options, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.provider_options).toStrictEqual({ ollama: { think: 'high' } })

        const without_options = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(without_options, {}, { install_signal_handlers: false })
        expect(calls[1]?.opts.provider_options).toBeUndefined()
      })
    })

    it('merges engine defaults.provider_options beneath the agent call layer', async () => {
      let seen: unknown
      const engine = create_engine({
        providers: { native_mock: {} },
        defaults: {
          provider_options: { native_mock: { from_default: true, shared: 'default' } },
        },
        custom_providers: {
          native_mock: () => ({
            kind: 'native',
            name: 'native_mock',
            invoke_turn: async (req) => {
              seen = req.provider_options
              return {
                text: '{"ok":true}',
                tool_calls: [],
                finish_reason: 'stop',
                usage: { input_tokens: 1, output_tokens: 1 },
              }
            },
            supports: () => true,
          }),
        },
      })
      await with_tmp_md(md_bare, async (path) => {
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
          model: 'test-model',
          provider_options: { native_mock: { from_agent: true, shared: 'agent' } },
        })
        await run(agent, {}, { install_signal_handlers: false })
      })
      expect(seen).toStrictEqual({
        native_mock: { from_default: true, from_agent: true, shared: 'agent' },
      })
    })

    it('omits every knob key when neither config nor frontmatter sets one', async () => {
      await with_tmp_md(md_bare, async (path) => {
        const { engine, calls } = make_mock_engine({ ok: true })
        const agent = define_agent({
          md_path: path,
          schema: z.object({ ok: z.boolean() }),
          engine,
        })
        await run(agent, {}, { install_signal_handlers: false })
        for (const key of ['provider', 'effort', 'temperature', 'max_tokens', 'top_p']) {
          expect(Object.hasOwn(calls[0]?.opts ?? {}, key)).toBe(false)
        }
      })
    })

    it('throws at factory time when max_tokens is not numeric', async () => {
      await with_tmp_md(
        ['---', 'max_tokens: lots', '---', '', 'body'].join('\n'),
        async (path) => {
          const { engine } = make_mock_engine({ ok: true })
          expect(() =>
            define_agent({ md_path: path, schema: z.object({ ok: z.boolean() }), engine }),
          ).toThrow(/max_tokens must be a number/)
        },
      )
    })

    it('throws at factory time when top_p is not numeric', async () => {
      await with_tmp_md(
        ['---', 'top_p: high', '---', '', 'body'].join('\n'),
        async (path) => {
          const { engine } = make_mock_engine({ ok: true })
          expect(() =>
            define_agent({ md_path: path, schema: z.object({ ok: z.boolean() }), engine }),
          ).toThrow(/top_p must be a number/)
        },
      )
    })

    it('throws at factory time on an unknown effort level, listing the valid ones', async () => {
      await with_tmp_md(
        ['---', 'effort: ultra', '---', '', 'body'].join('\n'),
        async (path) => {
          const { engine } = make_mock_engine({ ok: true })
          expect(() =>
            define_agent({ md_path: path, schema: z.object({ ok: z.boolean() }), engine }),
          ).toThrow(/effort must be one of none, low, medium, high, xhigh, max, got: ultra/)
        },
      )
    })
  })

  describe('substitution and option-shape edges', () => {
    it('leaves placeholders untouched for primitive inputs (no index access on strings)', async () => {
      await with_tmp_md('Echo {{0}} and {{who}}.', async (path) => {
        const { engine, calls } = make_mock_engine('ok')
        const agent = define_agent({ md_path: path, schema: z.string(), engine })
        await run(agent, 'abc', { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('Echo {{0}} and {{who}}.')
      })
    })

    it('omits the system key entirely (not an explicit undefined) without build_prompt', async () => {
      await with_tmp_md('Just a body.', async (path) => {
        const { engine, calls } = make_mock_engine('ok')
        const agent = define_agent({ md_path: path, schema: z.string(), engine })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls.length).toBe(1)
        expect(Object.hasOwn(calls[0]?.opts ?? {}, 'system')).toBe(false)
      })
    })

    it('omits the system key when build_prompt is set but the body is empty', async () => {
      await with_tmp_md(['---', 'name: bodyless', '---', ''].join('\n'), async (path) => {
        const { engine, calls } = make_mock_engine('ok')
        const agent = define_agent({
          md_path: path,
          schema: z.string(),
          engine,
          build_prompt: () => 'U',
        })
        await run(agent, {}, { install_signal_handlers: false })
        expect(calls[0]?.opts.prompt).toBe('U')
        expect(Object.hasOwn(calls[0]?.opts ?? {}, 'system')).toBe(false)
      })
    })

    it("rethrows the caller's own Error before calling the engine when the signal is already aborted", async () => {
      const cause = new Error('client went away')
      const { err, calls } = await run_pre_aborted(cause)
      expect(err).toBe(cause)
      expect(calls).toBe(0)
    })

    it('wraps a non-Error abort reason in aborted_error with that reason and no step index', async () => {
      const { err, calls } = await run_pre_aborted('queue drained')
      expect(err).toBeInstanceOf(aborted_error)
      expect((err as aborted_error).message).toBe('aborted before agent call')
      expect((err as aborted_error).reason).toBe('queue drained')
      expect((err as aborted_error).step_index).toBeUndefined()
      expect(calls).toBe(0)
    })
  })
})
