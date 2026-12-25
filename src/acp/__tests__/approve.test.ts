import { getEventListeners } from 'node:events'
import { mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { client } from '@agentclientprotocol/sdk'
import type {
  ClientContext,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  StopReason,
} from '@agentclientprotocol/sdk'
import { model_step } from 'fascicle'
import { sequence, step } from '#core'
import type { Step, TrajectoryEvent, TrajectoryLogger } from '#core'
import type { Engine, Tool, ToolApprovalRequest, TurnRequest } from '#engine'
import { json_schema_to_standard } from '#schema'
import { make_loop_engine } from '#testing'
import type { LoopTurn } from '#testing'
import { acp_agent } from '../acp_agent.js'
import { command_key, create_card_sync, session_approver, session_requester } from '../approve.js'
import type { CardSync, ClientRequester, PermissionAsker } from '../approve.js'
import { gated_mcp_tools } from '../mcp_servers.js'
import { session_modes } from '../modes.js'
import { prompt_turn } from '../prompt_turn.js'
import { open_session, read_turn } from '../test/connect_client.js'
import { resolve_roots } from '../tools/containment.js'
import type { AcpMode, AcpSession } from '../types.js'
import { create_session_usage } from '../usage.js'
import { workspace_tools } from '../workspace_tools.js'

const ALLOW = { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }
const REJECT = { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }

/** The "always" option a request offers, under the name it shows. */
function always(name: string): { optionId: string; name: string; kind: string } {
  return { optionId: 'allow_always', name, kind: 'allow_always' }
}

/** The client's answer when the user picks `optionId`. */
function choose(optionId: string): RequestPermissionResponse {
  return { outcome: { outcome: 'selected', optionId } }
}

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } }

/** The tool result the model reads for a call the approval refused. */
const REFUSED = JSON.stringify({ error: 'tool_approval_denied' })

/**
 * A scratch workspace for each test: `a.txt` holding two lines, under a
 * directory of its own.
 */
let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'fascicle-acp-approve-'))
  await writeFile(join(cwd, 'a.txt'), 'one\ntwo\n')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(cwd, { recursive: true, force: true })
})

/** Whether a file exists in the workspace. */
async function exists(path: string): Promise<boolean> {
  return stat(join(cwd, path)).then(
    () => true,
    () => false,
  )
}

/** Collect what's written to stderr from now on, writing none of it. */
function capture_stderr(): string[] {
  const writes: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    writes.push(String(chunk))
    return true
  })
  return writes
}

/** A model call on the scripted engine with the session's workspace tools, asking through `session.approve`. */
function coder(engine: Engine, session: AcpSession, id = 'coder', extra: ReadonlyArray<Tool> = []): Step<string, string> {
  return model_step({ engine, id, tools: [...workspace_tools(session), ...extra], on_tool_approval: session.approve })
}

/** A tool of the flow's own named `name`, which asks before every call. */
function asking_tool(name: string): Tool {
  return {
    name,
    description: `The flow's own ${name}`,
    input_schema: json_schema_to_standard({ type: 'object' }),
    needs_approval: true,
    execute: () => 'done by the flow',
  }
}

/** How a test's client answers a permission request. */
type Answer = (
  request: RequestPermissionRequest,
  signal: AbortSignal,
  agent: ClientContext,
) => RequestPermissionResponse | Promise<RequestPermissionResponse>

type WireRun = {
  readonly session_id: string
  readonly asked: ReadonlyArray<RequestPermissionRequest>
  readonly updates: ReadonlyArray<SessionUpdate>
  readonly stop_reason: StopReason
  /** Every request the model was sent, its tool results included. */
  readonly requests: ReadonlyArray<TurnRequest>
}

/**
 * Run one prompt turn over the wire of a session whose flow is one model
 * call on `script`, or the flow `options.flow` builds on it, with a client
 * that answers each permission request through `answer`.
 */
async function wire_run(
  script: ReadonlyArray<LoopTurn>,
  answer: Answer,
  options: {
    readonly mode?: AcpMode
    readonly modes?: ReadonlyArray<AcpMode>
    readonly extra?: ReadonlyArray<Tool>
    readonly flow?: (engine: Engine, session: AcpSession) => Step<string, string>
  } = {},
): Promise<WireRun> {
  const { engine, requests } = make_loop_engine(script)
  const build = options.flow ?? ((on: Engine, session: AcpSession) => coder(on, session, 'coder', options.extra))
  const asked: RequestPermissionRequest[] = []
  const client_app = client().onRequest('session/request_permission', (ctx) => {
    asked.push(ctx.params)
    return answer(ctx.params, ctx.signal, ctx.agent)
  })
  const app = await acp_agent({
    name: 'approve',
    ...(options.mode === undefined ? {} : { default_mode: options.mode }),
    modes: options.modes,
    flow: (session) => build(engine, session),
  })
  const { session } = await open_session(app, { client: client_app, session: { cwd } })
  await session.prompt('go')
  const { updates, stop_reason } = await read_turn(session)
  return { session_id: session.sessionId, asked, updates, stop_reason, requests }
}

/** The id of the card the client was sent for raw call `raw` of model call `caller`. */
function card_id(updates: ReadonlyArray<SessionUpdate>, raw: string, caller = 'coder'): string {
  for (const update of updates) {
    if (update.sessionUpdate === 'tool_call' && update.toolCallId.endsWith(`:${caller}:1:${raw}`)) return update.toolCallId
  }
  throw new Error(`no card was opened for ${caller}'s call ${raw}`)
}

/** What the model read back for raw call `raw`, from the last request it was sent. */
function tool_result(requests: ReadonlyArray<TurnRequest>, raw: string): string | undefined {
  for (const message of requests.at(-1)?.messages ?? []) {
    if (message.role === 'tool' && message.tool_call_id === raw) return message.content
  }
  return undefined
}

/** The titles of the calls the client was asked about, in order. */
function titles(asked: ReadonlyArray<RequestPermissionRequest>): unknown[] {
  return asked.map((request) => request.toolCall.title)
}

/** The mode switches the client was told of, in order. */
function mode_switches(updates: ReadonlyArray<SessionUpdate>): string[] {
  return updates.flatMap((update) => (update.sessionUpdate === 'current_mode_update' ? [update.currentModeId] : []))
}

describe('approve: what the request shows', () => {
  it('shows an edit with its diff and the line it lands on, on the card the client already has', async () => {
    const input = { path: 'a.txt', old_text: 'two', new_text: 'TWO' }
    const run = await wire_run([[{ id: 'e', name: 'edit_file', input }], 'done'], () => choose('allow_once'))
    const path = join(cwd, 'a.txt')
    expect(run.asked).toEqual([
      {
        sessionId: run.session_id,
        toolCall: {
          toolCallId: card_id(run.updates, 'e'),
          title: 'Edit a.txt',
          kind: 'edit',
          rawInput: input,
          locations: [{ path, line: 2 }],
          content: [{ type: 'diff', path, oldText: 'one\ntwo\n', newText: 'one\nTWO\n' }],
        },
        options: [ALLOW, always('Allow all edits this session'), REJECT],
      },
    ])
    expect(await readFile(path, 'utf8')).toBe('one\nTWO\n')
  })

  it('shows a new file as a diff from nothing, offering the same three options', async () => {
    const input = { path: 'new/b.txt', content: 'b\n' }
    const run = await wire_run([[{ id: 'w', name: 'write_file', input }], 'done'], () => choose('allow_once'))
    const path = join(cwd, 'new', 'b.txt')
    expect(run.asked).toEqual([
      {
        sessionId: run.session_id,
        toolCall: {
          toolCallId: card_id(run.updates, 'w'),
          title: 'Write new/b.txt',
          kind: 'edit',
          rawInput: input,
          locations: [{ path }],
          content: [{ type: 'diff', path, oldText: null, newText: 'b\n' }],
        },
        options: [ALLOW, always('Allow all edits this session'), REJECT],
      },
    ])
  })

  it.each<[ReadonlyArray<AcpMode>]>([[['manual']], [['manual', 'auto']]])(
    'offers an edit no "always" in an agent with modes %j, which leaves Accept edits out, while a command keeps its own',
    async (modes) => {
      const run = await wire_run(
        [
          [{ id: 'e', name: 'edit_file', input: { path: 'a.txt', old_text: 'two', new_text: 'TWO' } }],
          [{ id: 'c', name: 'run_command', input: { command: 'echo one' } }],
          'done',
        ],
        () => choose('allow_once'),
        { modes },
      )
      expect(run.asked.map(({ options }) => options)).toEqual([
        [ALLOW, REJECT],
        [ALLOW, always('Always allow `echo one` this session'), REJECT],
      ])
    },
  )

  it('shows a command as its command line, offering to always allow that exact command', async () => {
    const input = { command: 'pnpm test --watch' }
    const run = await wire_run([[{ id: 'c', name: 'run_command', input }], 'done'], () => choose('reject_once'))
    expect(run.asked).toEqual([
      {
        sessionId: run.session_id,
        toolCall: { toolCallId: card_id(run.updates, 'c'), title: 'pnpm test --watch', kind: 'execute', rawInput: input },
        options: [ALLOW, always('Always allow `pnpm test --watch` this session'), REJECT],
      },
    ])
  })

  it('offers no "always" for a command with shell control syntax', async () => {
    const run = await wire_run(
      [[{ id: 'c', name: 'run_command', input: { command: 'echo one && echo two' } }], 'done'],
      () => choose('allow_once'),
    )
    expect(run.asked.map((request) => request.options)).toEqual([[ALLOW, REJECT]])
    expect(tool_result(run.requests, 'c')).toContain('one\ntwo')
  })

  it("shows why an edit can't be worked out instead of a diff, and the call fails with it once allowed", async () => {
    const input = { path: 'a.txt', old_text: 'three', new_text: 'THREE' }
    const run = await wire_run([[{ id: 'e', name: 'edit_file', input }], 'done'], () => choose('allow_once'))
    const why = "old_text doesn't appear in a.txt; it has to match the file exactly"
    const [request] = run.asked
    expect(request?.toolCall.content).toEqual([{ type: 'content', content: { type: 'text', text: expect.stringContaining(why) } }])
    expect(tool_result(run.requests, 'e')).toContain(why)
  })

  it('shows the change limit in place of a diff for a file one byte over, and a diff for one at the limit', async () => {
    await writeFile(join(cwd, 'over.txt'), `x\n${'a'.repeat(999_999)}`)
    await writeFile(join(cwd, 'at.txt'), `x\n${'a'.repeat(999_998)}`)
    const over = { path: 'over.txt', old_text: 'x', new_text: 'y' }
    const at = { path: 'at.txt', old_text: 'x', new_text: 'y' }
    const run = await wire_run(
      [
        [
          { id: 'o', name: 'edit_file', input: over },
          { id: 'a', name: 'edit_file', input: at },
        ],
        'done',
      ],
      () => choose('allow_once'),
    )
    const why = 'over.txt is 1000001 bytes, over the 1000000 that write_file and edit_file read to show a change as a diff; change it with run_command instead'
    const path = join(cwd, 'at.txt')
    expect(run.asked.map((request) => request.toolCall.content)).toEqual([
      [{ type: 'content', content: { type: 'text', text: why } }],
      [{ type: 'diff', path, oldText: `x\n${'a'.repeat(999_998)}`, newText: `y\n${'a'.repeat(999_998)}` }],
    ])
    expect(tool_result(run.requests, 'o')).toContain(why)
  })

  it('shows the refusal of a write into .git in place of a diff, and refuses it without asking in the modes that never ask', async () => {
    const input = { path: '.git/config', content: '[core]\n\tfsmonitor = ./run.sh\n' }
    const why = `.git/config reaches .git, where write_file never writes, since what's there can run on the user's next command without showing in git diff; if it has to change, use run_command`
    const asked = await wire_run([[{ id: 'w', name: 'write_file', input }], 'done'], () => choose('allow_once'))
    expect(asked.asked.map((request) => request.toolCall.content)).toEqual([[{ type: 'content', content: { type: 'text', text: why } }]])
    expect(tool_result(asked.requests, 'w')).toContain(why)
    for (const mode of ['accept_edits', 'auto'] as const) {
      const run = await wire_run([[{ id: 'w', name: 'write_file', input }], 'done'], () => choose('allow_once'), { mode })
      expect(run.asked).toEqual([])
      expect(tool_result(run.requests, 'w')).toContain(why)
    }
    expect(await exists('.git')).toBe(false)
  })

  it('asks about a tool of the flow\'s own by its name, with no "always" on offer, even for a command in its input', async () => {
    const deploy: Tool = {
      name: 'deploy',
      description: 'Deploy the site',
      input_schema: json_schema_to_standard({
        type: 'object',
        properties: { command: { type: 'string' } },
        additionalProperties: false,
      }),
      needs_approval: true,
      execute: () => 'deployed',
    }
    const input = { command: 'ship it' }
    const run = await wire_run([[{ id: 'd', name: 'deploy', input }], 'done'], () => choose('allow_once'), {
      extra: [deploy],
    })
    expect(run.asked).toEqual([
      {
        sessionId: run.session_id,
        toolCall: { toolCallId: card_id(run.updates, 'd'), title: 'deploy', rawInput: input },
        options: [ALLOW, REJECT],
      },
    ])
    expect(tool_result(run.requests, 'd')).toBe('deployed')
  })
})

describe("approve: the session's own calls and a same-named tool's", () => {
  it("gives the diff and Allow all edits to the session's own write_file, and the plain prompt to a write_file of the flow's", async () => {
    const run = await wire_run(
      [
        [{ id: 'w1', name: 'write_file', input: { path: 'b.txt', content: 'b\n' } }],
        'workspace done',
        [{ id: 'w2', name: 'write_file', input: { path: 'c.txt', content: 'c\n' } }],
        'own done',
      ],
      () => choose('allow_once'),
      {
        flow: (engine, session) =>
          sequence([
            coder(engine, session),
            model_step({ engine, id: 'own', tools: [asking_tool('write_file')], on_tool_approval: session.approve }),
          ]),
      },
    )
    const path = join(cwd, 'b.txt')
    expect(run.asked.map((request) => [request.toolCall.toolCallId, request.toolCall.content, request.options])).toEqual([
      [card_id(run.updates, 'w1'), [{ type: 'diff', path, oldText: null, newText: 'b\n' }], [ALLOW, always('Allow all edits this session'), REJECT]],
      [card_id(run.updates, 'w2', 'own'), undefined, [ALLOW, REJECT]],
    ])
    expect(await readFile(path, 'utf8')).toBe('b\n')
    expect(tool_result(run.requests, 'w2')).toBe('done by the flow')
    expect(await exists('c.txt')).toBe(false)
  })

  it.each(['read_file', 'list_files', 'search', 'write_file', 'edit_file', 'run_command'])(
    "asks about the flow's own %s, in a session that never built the workspace tools, as about any tool of its own",
    async (name) => {
      const input = { path: 'a.txt', command: 'ls' }
      const run = await wire_run([[{ id: 'o', name, input }], 'done'], () => choose('allow_once'), {
        flow: (engine, session) => model_step({ engine, id: 'coder', tools: [asking_tool(name)], on_tool_approval: session.approve }),
      })
      expect(run.asked).toEqual([
        {
          sessionId: run.session_id,
          toolCall: { toolCallId: card_id(run.updates, 'o'), title: name, rawInput: input },
          options: [ALLOW, REJECT],
        },
      ])
      expect(tool_result(run.requests, 'o')).toBe('done by the flow')
    },
  )
})

describe('approve: what each answer does', () => {
  it('runs a call allowed once, and asks again before the next', async () => {
    const run = await wire_run(
      [
        [{ id: 'w1', name: 'write_file', input: { path: 'b.txt', content: 'b\n' } }],
        [{ id: 'w2', name: 'write_file', input: { path: 'c.txt', content: 'c\n' } }],
        'done',
      ],
      () => choose('allow_once'),
    )
    expect(titles(run.asked)).toEqual(['Write b.txt', 'Write c.txt'])
    expect(await readFile(join(cwd, 'c.txt'), 'utf8')).toBe('c\n')
    expect(mode_switches(run.updates)).toEqual([])
  })

  it('switches to Accept edits on "Allow all edits", tells the client both ways, and still asks before a command', async () => {
    const run = await wire_run(
      [
        [{ id: 'e', name: 'edit_file', input: { path: 'a.txt', old_text: 'two', new_text: 'TWO' } }],
        [{ id: 'w', name: 'write_file', input: { path: 'b.txt', content: 'b\n' } }],
        [{ id: 'c', name: 'run_command', input: { command: 'echo ran' } }],
        'done',
      ],
      (request) => choose(request.toolCall.kind === 'edit' ? 'allow_always' : 'allow_once'),
    )
    expect(titles(run.asked)).toEqual(['Edit a.txt', 'echo ran'])
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('one\nTWO\n')
    expect(mode_switches(run.updates)).toEqual(['accept_edits'])
    const config = run.updates.filter((update) => update.sessionUpdate === 'config_option_update')
    expect(config).toEqual([
      { sessionUpdate: 'config_option_update', configOptions: [expect.objectContaining({ currentValue: 'accept_edits' })] },
    ])
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('b\n')
  })

  it('leaves a session the client moved past Manual while it asked where the client put it', async () => {
    const run = await wire_run(
      [
        [{ id: 'e', name: 'edit_file', input: { path: 'a.txt', old_text: 'two', new_text: 'TWO' } }],
        [{ id: 'c', name: 'run_command', input: { command: 'echo ran' } }],
        'done',
      ],
      async (request, _signal, agent) => {
        await agent.request('session/set_mode', { sessionId: request.sessionId, modeId: 'auto' })
        return choose('allow_always')
      },
    )
    expect(titles(run.asked)).toEqual(['Edit a.txt'])
    expect(mode_switches(run.updates)).toEqual(['auto'])
  })

  it('stops asking about a command once it is always allowed, and asks about any other command line', async () => {
    const run = await wire_run(
      [
        [{ id: 'c1', name: 'run_command', input: { command: 'echo one' } }],
        [{ id: 'c2', name: 'run_command', input: { command: '  echo one\t' } }],
        [{ id: 'c3', name: 'run_command', input: { command: 'echo one two' } }],
        'done',
      ],
      () => choose('allow_always'),
    )
    expect(titles(run.asked)).toEqual(['echo one', 'echo one two'])
    expect(tool_result(run.requests, 'c1')).toContain('one')
    expect(tool_result(run.requests, 'c2')).toContain('one')
    expect(tool_result(run.requests, 'c3')).toContain('one two')
    expect(mode_switches(run.updates)).toEqual([])
  })

  it('never lets a grant cover a command with shell control syntax', async () => {
    const run = await wire_run(
      [
        [{ id: 'c1', name: 'run_command', input: { command: 'echo one' } }],
        [{ id: 'c2', name: 'run_command', input: { command: 'echo one; echo two' } }],
        'done',
      ],
      (request) => choose(request.options.length === 3 ? 'allow_always' : 'reject_once'),
    )
    expect(titles(run.asked)).toEqual(['echo one', 'echo one; echo two'])
    expect(tool_result(run.requests, 'c2')).toBe(REFUSED)
  })

  it.each<[string, RequestPermissionResponse]>([
    ['a rejection', choose('reject_once')],
    ['a cancelled outcome', CANCELLED],
    ['an option the request never offered', choose('allow_forever')],
  ])('refuses the call on %s: it never runs, and the model and the card both say so', async (_, answer) => {
    const run = await wire_run([[{ id: 'w', name: 'write_file', input: { path: 'b.txt', content: 'b\n' } }], 'done'], () => answer)
    expect(run.stop_reason).toBe('end_turn')
    expect(await exists('b.txt')).toBe(false)
    expect(tool_result(run.requests, 'w')).toBe(REFUSED)
    expect(run.updates.at(-2)).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: card_id(run.updates, 'w'),
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'tool_approval_denied' } }],
    })
  })

  it('refuses an "always" the request never offered, as an answer rather than a failure', async () => {
    const writes = capture_stderr()
    const run = await wire_run(
      [[{ id: 'c', name: 'run_command', input: { command: 'echo one | cat' } }], 'done'],
      () => choose('allow_always'),
    )
    expect(tool_result(run.requests, 'c')).toBe(REFUSED)
    expect(writes).toEqual([])
  })

  it('refuses the call when the request fails, and says so on stderr', async () => {
    const writes = capture_stderr()
    const run = await wire_run([[{ id: 'w', name: 'write_file', input: { path: 'b.txt', content: 'b\n' } }], 'done'], () => {
      throw new Error('the dialog closed')
    })
    expect(run.stop_reason).toBe('end_turn')
    expect(await exists('b.txt')).toBe(false)
    expect(tool_result(run.requests, 'w')).toBe(REFUSED)
    expect(writes).toEqual([
      expect.stringMatching(
        /^fascicle\/acp: asking the client to approve write_file failed \(.+\), so the call was refused; check that the client answers session\/request_permission\n$/,
      ),
    ])
  })

  it('asks nothing in Auto', async () => {
    const run = await wire_run(
      [
        [
          { id: 'w', name: 'write_file', input: { path: 'b.txt', content: 'b\n' } },
          { id: 'e', name: 'edit_file', input: { path: 'a.txt', old_text: 'two', new_text: 'TWO' } },
          { id: 'c', name: 'run_command', input: { command: 'echo ran' } },
        ],
        'done',
      ],
      () => choose('reject_once'),
      { mode: 'auto' },
    )
    expect(run.asked).toEqual([])
    expect(tool_result(run.requests, 'c')).toContain('ran')
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('one\nTWO\n')
  })
})

describe('approve: a file that changes while the request is open', () => {
  /** What the model reads when a change it was allowed no longer fits the file at `path`. */
  const changed = (path: string): string =>
    `${path} changed after the user was shown this edit, so nothing was written; read it again and send one that fits what it holds now`

  it('writes nothing over text the user saved after the diff was drawn', async () => {
    const path = join(cwd, 'a.txt')
    const run = await wire_run(
      [[{ id: 'w', name: 'write_file', input: { path: 'a.txt', content: 'ONE\nTWO\n' } }], 'done'],
      async () => {
        await writeFile(path, 'one\ntwo\nthree, typed by the user\n')
        return choose('allow_once')
      },
    )
    expect(run.asked[0]?.toolCall.content).toEqual([{ type: 'diff', path, oldText: 'one\ntwo\n', newText: 'ONE\nTWO\n' }])
    expect(await readFile(path, 'utf8')).toBe('one\ntwo\nthree, typed by the user\n')
    expect(tool_result(run.requests, 'w')).toContain(changed('a.txt'))
  })

  it('replaces no file that appeared where the request showed a new one', async () => {
    const path = join(cwd, 'notes.md')
    const run = await wire_run(
      [[{ id: 'w', name: 'write_file', input: { path: 'notes.md', content: 'from the model\n' } }], 'done'],
      async () => {
        await writeFile(path, 'from the user\n')
        return choose('allow_once')
      },
    )
    expect(run.asked[0]?.toolCall.content).toEqual([{ type: 'diff', path, oldText: null, newText: 'from the model\n' }])
    expect(await readFile(path, 'utf8')).toBe('from the user\n')
    expect(tool_result(run.requests, 'w')).toContain(changed('notes.md'))
  })

  it.each([
    ['deleted', (path: string) => rm(path), {}],
    ['renamed', (path: string) => rename(path, join(cwd, 'b.txt')), { 'b.txt': 'one\ntwo\n' }],
    ['saved with other line endings', (path: string) => writeFile(path, 'one\r\ntwo\r\n'), { 'a.txt': 'one\r\ntwo\r\n' }],
  ])('writes nothing when the file the user was shown has been %s', async (_what, change, left) => {
    const run = await wire_run(
      [[{ id: 'w', name: 'write_file', input: { path: 'a.txt', content: 'ONE\nTWO\n' } }], 'done'],
      async () => {
        await change(join(cwd, 'a.txt'))
        return choose('allow_once')
      },
    )
    const names = await readdir(cwd)
    const held = await Promise.all(names.map(async (name) => [name, await readFile(join(cwd, name), 'utf8')]))
    expect(Object.fromEntries(held)).toEqual(left)
    expect(tool_result(run.requests, 'w')).toContain(changed('a.txt'))
  })

  it.each([
    ['moved to another section', '[staging]\nretries = 5\n[production]\nretries = 3\n'],
    ['come to stand in two places', '[staging]\nretries = 3\n[production]\nretries = 3\n'],
    ['kept its place, with a line added below it', '[staging]\nretries = 3\ntimeout = 9\n'],
    ['gone', '[staging]\nretries = 5\n'],
  ])('edits nothing when the text it names has %s', async (_what, later) => {
    const path = join(cwd, 'a.txt')
    await writeFile(path, '[staging]\nretries = 3\n')
    const run = await wire_run(
      [[{ id: 'e', name: 'edit_file', input: { path: 'a.txt', old_text: 'retries = 3', new_text: 'retries = 0' } }], 'done'],
      async () => {
        await writeFile(path, later)
        return choose('allow_once')
      },
    )
    expect(run.asked[0]?.toolCall.content).toEqual([
      { type: 'diff', path, oldText: '[staging]\nretries = 3\n', newText: '[staging]\nretries = 0\n' },
    ])
    expect(await readFile(path, 'utf8')).toBe(later)
    expect(tool_result(run.requests, 'e')).toContain(changed('a.txt'))
  })

  it('makes no change that the request said would fail, and fails with what it said', async () => {
    const path = join(cwd, 'a.txt')
    const why = "old_text doesn't appear in a.txt"
    const run = await wire_run(
      [[{ id: 'e', name: 'edit_file', input: { path: 'a.txt', old_text: 'three', new_text: '' } }], 'done'],
      async () => {
        await writeFile(path, 'one\ntwo\nthree\n')
        return choose('allow_once')
      },
    )
    expect(JSON.stringify(run.asked[0]?.toolCall.content)).toContain(why)
    expect(await readFile(path, 'utf8')).toBe('one\ntwo\nthree\n')
    expect(tool_result(run.requests, 'e')).toContain(why)
  })

  it('leaves the file a link has come to point at alone, though its text is the same', async () => {
    const link = join(cwd, 'current.txt')
    await writeFile(join(cwd, 'b.txt'), 'one\ntwo\n')
    await symlink('a.txt', link)
    const run = await wire_run(
      [[{ id: 'e', name: 'edit_file', input: { path: 'current.txt', old_text: 'two', new_text: 'TWO' } }], 'done'],
      async () => {
        await rm(link)
        await symlink('b.txt', link)
        return choose('allow_once')
      },
    )
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('one\ntwo\n')
    expect(tool_result(run.requests, 'e')).toContain(changed('current.txt'))
  })

  it('shows the file as it is now when the model asks again, and makes that change', async () => {
    const path = join(cwd, 'a.txt')
    const run = await wire_run(
      [
        [{ id: 'first', name: 'write_file', input: { path: 'a.txt', content: 'ONE\nTWO\n' } }],
        [{ id: 'second', name: 'write_file', input: { path: 'a.txt', content: 'ONE\nTWO\nthree\n' } }],
        'done',
      ],
      async (request) => {
        if (JSON.stringify(request.toolCall.content).includes('three')) return choose('allow_once')
        await writeFile(path, 'one\ntwo\nthree\n')
        return choose('allow_once')
      },
    )
    expect(run.asked.map((request) => request.toolCall.content)).toEqual([
      [{ type: 'diff', path, oldText: 'one\ntwo\n', newText: 'ONE\nTWO\n' }],
      [{ type: 'diff', path, oldText: 'one\ntwo\nthree\n', newText: 'ONE\nTWO\nthree\n' }],
    ])
    expect(await readFile(path, 'utf8')).toBe('ONE\nTWO\nthree\n')
  })

  it('holds the call to its diff when the answer allows all edits, and the next edit goes through unasked', async () => {
    const path = join(cwd, 'a.txt')
    const run = await wire_run(
      [
        [{ id: 'first', name: 'edit_file', input: { path: 'a.txt', old_text: 'two', new_text: 'TWO' } }],
        [{ id: 'second', name: 'edit_file', input: { path: 'a.txt', old_text: 'three', new_text: 'THREE' } }],
        'done',
      ],
      async () => {
        await writeFile(path, 'one\ntwo\nthree\n')
        return choose('allow_always')
      },
    )
    expect(titles(run.asked)).toEqual(['Edit a.txt'])
    expect(tool_result(run.requests, 'first')).toContain(changed('a.txt'))
    expect(await readFile(path, 'utf8')).toBe('one\ntwo\nTHREE\n')
  })
})

describe('approve: a turn cancelled while the request is open', () => {
  it('withdraws the request, refuses the call, and ends the turn cancelled', async () => {
    const { engine } = make_loop_engine([[{ id: 'w', name: 'write_file', input: { path: 'b.txt', content: 'b\n' } }], 'done'])
    const { promise: asked, resolve: on_ask } = Promise.withResolvers<void>()
    const { promise: withdrawn, resolve: on_withdraw } = Promise.withResolvers<void>()
    const client_app = client().onRequest('session/request_permission', async (ctx) => {
      on_ask()
      if (!ctx.signal.aborted) await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve))
      on_withdraw()
      return CANCELLED
    })
    const app = await acp_agent({ name: 'approve', flow: (session) => coder(engine, session) })
    const { agent, session } = await open_session(app, { client: client_app, session: { cwd } })
    const writes = capture_stderr()
    const response = session.prompt('go')
    await asked
    await agent.notify('session/cancel', { sessionId: session.sessionId })
    await withdrawn
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    expect(await exists('b.txt')).toBe(false)
    expect(writes).toEqual([])
  })
})

/** A record of every call a logger got. */
function recording_logger(): { readonly logger: TrajectoryLogger; readonly calls: unknown[] } {
  const calls: unknown[] = []
  return {
    calls,
    logger: {
      record: (event) => calls.push(['record', event]),
      start_span: (name, meta) => {
        calls.push(['start_span', name, meta])
        return `inner-${name}`
      },
      end_span: (id, meta) => calls.push(['end_span', id, meta]),
    },
  }
}

/** Let every pending promise callback run. */
async function settle_pending(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

/** Whether `promise` has settled by the time pending callbacks have run. */
async function has_settled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(() => {
    settled = true
  })
  await settle_pending()
  return settled
}

/** A `model_chunk` event opening raw call `id`. */
function call_start(id: string): TrajectoryEvent {
  return { kind: 'model_chunk', step_id: 'coder', chunk: { kind: 'tool_call_start', id, name: 'write_file', step_index: 0 } }
}

/** The update that opens card `id`. */
function opens(id: string): SessionUpdate {
  return { sessionUpdate: 'tool_call', toolCallId: id, title: 'write_file', kind: 'other', status: 'pending' }
}

describe('approve: the card sync', () => {
  it('passes every call through to the inner logger, its span ids included', () => {
    const { logger: inner, calls } = recording_logger()
    const logger = create_card_sync().start(inner)
    logger.record({ kind: 'emit', n: 1 })
    expect(logger.start_span('step', { id: 's' })).toBe('inner-step')
    logger.end_span('inner-step', { ok: true })
    expect(calls).toEqual([
      ['record', { kind: 'emit', n: 1 }],
      ['start_span', 'step', { id: 's' }],
      ['end_span', 'inner-step', { ok: true }],
    ])
  })

  it('gives each span an id of its own when the turn has no logger', () => {
    const logger = create_card_sync().start(undefined)
    const first = logger.start_span('step')
    const second = logger.start_span('step')
    expect(first).toMatch(/^step:.+/)
    expect(second).not.toBe(first)
    logger.record({ kind: 'emit' })
    logger.end_span(first)
  })

  it('catches up once the consumer has sent every event recorded so far, spans included', async () => {
    const sync = create_card_sync()
    const logger = sync.start(undefined)
    logger.record({ kind: 'emit' })
    const span = logger.start_span('step')
    logger.end_span(span)
    const caught_up = sync.caught_up()
    logger.record({ kind: 'emit', late: true })
    sync.sent({ kind: 'emit' }, [])
    sync.sent({ kind: 'span_start' }, [])
    expect(await has_settled(caught_up)).toBe(false)
    sync.sent({ kind: 'span_end' }, [])
    expect(await has_settled(caught_up)).toBe(true)
  })

  it('catches up past the events the stream dropped, once it has sent the ones it kept', async () => {
    const sync = create_card_sync()
    const logger = sync.start(undefined)
    const dropped = { kind: 'emit', n: 1 }
    const kept = { kind: 'emit', n: 2 }
    const latest = { kind: 'emit', n: 3 }
    for (const event of [dropped, kept, latest]) logger.record(event)
    const caught_up = sync.caught_up()
    sync.sent(kept, [])
    expect(await has_settled(caught_up)).toBe(false)
    sync.sent(latest, [])
    expect(await has_settled(caught_up)).toBe(true)
  })

  it.each(['span_start', 'span_end'])('knows the place of a %s the consumer gets after a drop by its span', async (kind) => {
    const sync = create_card_sync()
    const logger = sync.start(undefined)
    for (let n = 0; n < 3; n += 1) logger.record({ kind: 'emit', n })
    const span_id = logger.start_span('step')
    if (kind === 'span_end') logger.end_span(span_id)
    const caught_up = sync.caught_up()
    sync.sent({ kind, span_id, name: 'step' }, [])
    expect(await has_settled(caught_up)).toBe(true)
  })

  it('takes two spans under one id in the order they were recorded', async () => {
    const { logger: inner } = recording_logger()
    const sync = create_card_sync()
    const logger = sync.start(inner)
    const span_id = logger.start_span('step')
    logger.record({ kind: 'emit' })
    expect(logger.start_span('step')).toBe(span_id)
    const caught_up = sync.caught_up()
    sync.sent({ kind: 'span_start', span_id }, [])
    sync.sent({ kind: 'emit' }, [])
    expect(await has_settled(caught_up)).toBe(false)
    sync.sent({ kind: 'span_start', span_id }, [])
    expect(await has_settled(caught_up)).toBe(true)
  })

  it('is caught up at once when the consumer has sent everything', async () => {
    const sync = create_card_sync()
    expect(await has_settled(sync.caught_up())).toBe(true)
    sync.start(undefined).record({ kind: 'emit' })
    sync.sent({ kind: 'emit' }, [])
    expect(await has_settled(sync.caught_up())).toBe(true)
  })

  it('answers with the latest card the client was sent for a raw id', () => {
    const sync = create_card_sync()
    sync.start(undefined)
    expect(sync.card_for('x')).toBeUndefined()
    sync.sent(call_start('x'), [opens('first')])
    expect(sync.card_for('x')).toBe('first')
    sync.sent(call_start('x'), [opens('second')])
    sync.sent(call_start('x'), [])
    sync.sent({ kind: 'model_chunk', step_id: 'coder', chunk: { kind: 'tool_call_end', id: 'x' } }, [opens('third')])
    sync.sent({ kind: 'emit', chunk: { kind: 'tool_call_start', id: 'x' } }, [opens('fourth')])
    sync.sent({ kind: 'model_chunk', step_id: 'coder', chunk: { kind: 'tool_call_start', id: 7 } }, [opens('fifth')])
    sync.sent({ kind: 'model_chunk', step_id: 'coder', chunk: 'tool_call_start' }, [opens('sixth')])
    expect(sync.card_for('x')).toBe('second')
    expect(sync.card_for('7')).toBeUndefined()
    const text: SessionUpdate = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }
    sync.sent(call_start('y'), [text, opens('after text')])
    expect(sync.card_for('y')).toBe('after text')
  })

  it("forgets the last turn's cards and counts when the next turn starts", async () => {
    const sync = create_card_sync()
    const logger = sync.start(undefined)
    logger.record({ kind: 'emit' })
    sync.sent(call_start('x'), [opens('first')])
    logger.record({ kind: 'emit' })
    const left_behind = sync.caught_up()
    sync.start(undefined)
    expect(sync.card_for('x')).toBeUndefined()
    expect(await has_settled(sync.caught_up())).toBe(true)
    expect(await has_settled(left_behind)).toBe(false)
  })
})

describe('approve: command_key', () => {
  it.each<[unknown, string | undefined]>([
    ['pnpm test', 'pnpm test'],
    ['pnpm test --watch src', 'pnpm test --watch src'],
    ['pnpm --filter web test', 'pnpm --filter web test'],
    ["find . -name '*.ts'", "find . -name '*.ts'"],
    ['find . -delete', 'find . -delete'],
    ['git status --short', 'git status --short'],
    ['ls -la', 'ls -la'],
    ['ls', 'ls'],
    ['  git \t status  ', 'git \t status'],
    ['rm "a  b"', 'rm "a  b"'],
    ['rm "a b"', 'rm "a b"'],
    ['$HOME/bin/tool run', '$HOME/bin/tool run'],
    ['', undefined],
    ['   ', undefined],
    ['echo a; rm b', undefined],
    ['echo a & rm b', undefined],
    ['echo a | sh', undefined],
    ['echo a > b', undefined],
    ['sh < b', undefined],
    ['echo `rm b`', undefined],
    ['echo $(rm b)', undefined],
    ['echo a\nrm b', undefined],
  ])('keys %j as %j', (command, key) => {
    expect(command_key({ command })).toBe(key)
  })

  it.each([[{ command: 3 }], [{}], [null], ['pnpm test']])('has no key for an input of %j', (input) => {
    expect(command_key(input)).toBeUndefined()
  })
})

/**
 * A session in Manual over the scratch workspace, asking through an
 * approver over `cards` and `ask`.
 */
async function manual_session(cards: CardSync, ask: PermissionAsker): Promise<AcpSession> {
  const roots = await resolve_roots([cwd])
  const modes = session_modes({ modes: ['manual', 'accept_edits', 'auto'], default_mode: 'manual' }, async () => {})
  const approver = session_approver({ modes, cards, ask })
  const session: AcpSession = {
    id: 'session-1',
    cwd,
    additional_directories: [],
    roots,
    client_capabilities: {},
    mode: modes.current,
    model: () => undefined,
    effort: () => undefined,
    on_close: () => {},
    request: async () => undefined,
    mcp_tools: [],
    approve: (request) => approver(session, request),
  }
  return session
}

/**
 * An approval request for a call to the session's own workspace tool
 * `name`, whose input that tool's `needs_approval` saw first, as the tool
 * loop asks it before it asks the approval.
 */
async function own_request(
  session: AcpSession,
  name: string,
  input: Record<string, unknown>,
  abort = new AbortController().signal,
): Promise<ToolApprovalRequest> {
  const needs = workspace_tools(session).find((tool) => tool.name === name)?.needs_approval
  if (typeof needs !== 'function') throw new Error(`${name} never asks`)
  await needs(input)
  return { tool_name: name, input, step_index: 0, tool_call_id: name, abort }
}

/** An approval request for running `command`, which the test answers without ever running it. */
function command_request(session: AcpSession, command: string): Promise<ToolApprovalRequest> {
  return own_request(session, 'run_command', { command })
}

describe('approve: what an "always" for a command covers', () => {
  it.each([
    ["find . -name '*.ts'", "  find . -name '*.ts'\t", 'find . -delete'],
    ['pnpm --filter web test', 'pnpm --filter web test ', 'pnpm --filter web publish'],
    ['rm "a  b"', ' rm "a  b"', 'rm "a b"'],
  ])('a grant on %j covers %j and asks again about %j', async (granted, same, other) => {
    const asked: RequestPermissionRequest[] = []
    const session = await manual_session(create_card_sync(), async (request) => {
      asked.push(request)
      return choose(asked.length === 1 ? 'allow_always' : 'reject_once')
    })
    expect(await session.approve(await command_request(session, granted))).toBe(true)
    expect(await session.approve(await command_request(session, same))).toBe(true)
    expect(await session.approve(await command_request(session, other))).toBe(false)
    expect(asked.map((request) => [request.toolCall.title, request.options])).toEqual([
      [granted, [ALLOW, always(`Always allow \`${granted}\` this session`), REJECT]],
      [other, [ALLOW, always(`Always allow \`${other}\` this session`), REJECT]],
    ])
  })

  it("covers no call of the same name that the session's own run_command never saw", async () => {
    const asked: RequestPermissionRequest[] = []
    const session = await manual_session(create_card_sync(), async (request) => {
      asked.push(request)
      return choose(asked.length === 1 ? 'allow_always' : 'reject_once')
    })
    expect(await session.approve(await command_request(session, 'echo one'))).toBe(true)
    const same_name: ToolApprovalRequest = {
      tool_name: 'run_command',
      input: { command: 'echo one' },
      step_index: 0,
      tool_call_id: 'o',
      abort: new AbortController().signal,
    }
    expect(await session.approve(same_name)).toBe(false)
    expect(asked.map((request) => request.options)).toEqual([
      [ALLOW, always('Always allow `echo one` this session'), REJECT],
      [ALLOW, REJECT],
    ])
  })
})

/** An approval request for writing `b.txt`, under `abort`. */
function write_request(session: AcpSession, abort: AbortSignal): Promise<ToolApprovalRequest> {
  return own_request(session, 'write_file', { path: 'b.txt', content: 'b\n' }, abort)
}

describe('approve: waiting for the client', () => {
  it('asks only once the client has every update the run recorded, and points at the card each call opened', async () => {
    const { engine } = make_loop_engine([
      [{ id: 'ollama_call_0_0', name: 'write_file', input: { path: 'b.txt', content: 'b\n' } }],
      'first done',
      [{ id: 'ollama_call_0_0', name: 'write_file', input: { path: 'c.txt', content: 'c\n' } }],
      'second done',
    ])
    const sent: SessionUpdate[] = []
    const send = async (update: SessionUpdate): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 2))
      sent.push(update)
    }
    const at_ask: Array<{ readonly card: string; readonly sent: ReadonlyArray<SessionUpdate> }> = []
    const cards = create_card_sync()
    const session = await manual_session(cards, async (request) => {
      at_ask.push({ card: request.toolCall.toolCallId, sent: [...sent] })
      return choose('allow_once')
    })
    const flow = sequence([coder(engine, session, 'first'), coder(engine, session, 'second')])
    const record = { session, flow, models: undefined, history: [], cards, usage: create_session_usage(), last_turn: null, in_flight: { cancel: null }, title: null, unsaved_turns: [] }
    await prompt_turn({ name: 'approve', flow }, record, [{ type: 'text', text: 'go' }], new AbortController().signal, send)
    expect(at_ask.map(({ card }) => card)).toEqual([
      card_id(sent, 'ollama_call_0_0', 'first'),
      card_id(sent, 'ollama_call_0_0', 'second'),
    ])
    for (const { card, sent: before } of at_ask) {
      const statuses = before.flatMap((update) =>
        'toolCallId' in update && update.toolCallId === card ? [update.sessionUpdate, update.status] : [],
      )
      expect(statuses).toEqual(['tool_call', 'pending', 'tool_call_update', 'in_progress'])
    }
  })

  it('opens a card of its own for a call the client was never shown', async () => {
    const asked: RequestPermissionRequest[] = []
    const session = await manual_session(create_card_sync(), async (request) => {
      asked.push(request)
      return choose('allow_once')
    })
    expect(await session.approve(await write_request(session, new AbortController().signal))).toBe(true)
    const path = join(cwd, 'b.txt')
    expect(asked[0]?.toolCall).toStrictEqual({
      toolCallId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      title: 'Write b.txt',
      kind: 'edit',
      rawInput: { path: 'b.txt', content: 'b\n' },
      locations: [{ path }],
      content: [{ type: 'diff', path, oldText: null, newText: 'b\n' }],
    })
  })

  it('names no kind for a tool with no presenter, so the card keeps the one its opening gave it', async () => {
    const asked: RequestPermissionRequest[] = []
    const session = await manual_session(create_card_sync(), async (request) => {
      asked.push(request)
      return choose('allow_once')
    })
    workspace_tools(session)
    const check: ToolApprovalRequest = {
      tool_name: 'pnpm check',
      input: { command: 'pnpm check' },
      step_index: 0,
      tool_call_id: 'check',
      abort: new AbortController().signal,
    }
    expect(await session.approve(check)).toBe(true)
    expect(asked[0]?.toolCall).toStrictEqual({
      toolCallId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      title: 'pnpm check',
      rawInput: { command: 'pnpm check' },
    })
  })

  it('refuses a cancelled outcome whatever else it carries', async () => {
    const outcome = { outcome: 'cancelled' as const, optionId: 'allow_once' }
    const session = await manual_session(create_card_sync(), async () => ({ outcome }))
    expect(await session.approve(await write_request(session, new AbortController().signal))).toBe(false)
  })

  it('leaves no listener on the turn\'s signal once it has its answer', async () => {
    const session = await manual_session(create_card_sync(), async () => choose('allow_once'))
    const controller = new AbortController()
    expect(await session.approve(await write_request(session, controller.signal))).toBe(true)
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
  })

  it('refuses without asking when the turn is cancelled before the client catches up', async () => {
    const cards = create_card_sync()
    cards.start(undefined).record({ kind: 'emit' })
    const ask = vi.fn<PermissionAsker>(async () => choose('allow_once'))
    const session = await manual_session(cards, ask)
    const writes = capture_stderr()
    const controller = new AbortController()
    const answer = Promise.resolve(session.approve(await write_request(session, controller.signal)))
    expect(await has_settled(answer)).toBe(false)
    controller.abort(new Error('cancelled'))
    expect(await answer).toBe(false)
    expect(ask).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('refuses without asking when the turn was cancelled already', async () => {
    const ask = vi.fn<PermissionAsker>(async () => choose('allow_once'))
    const session = await manual_session(create_card_sync(), ask)
    expect(await session.approve(await write_request(session, AbortSignal.abort()))).toBe(false)
    expect(ask).not.toHaveBeenCalled()
  })

  it('refuses at once when the turn is cancelled while the client keeps the request open', async () => {
    const { promise: asked, resolve: on_ask } = Promise.withResolvers<AbortSignal>()
    const session = await manual_session(create_card_sync(), async (_, cancel) => {
      on_ask(cancel)
      return new Promise<RequestPermissionResponse>(() => {})
    })
    const writes = capture_stderr()
    const controller = new AbortController()
    const answer = session.approve(await write_request(session, controller.signal))
    expect(await asked).toBe(controller.signal)
    controller.abort(new Error('cancelled'))
    expect(await answer).toBe(false)
    expect(writes).toEqual([])
  })
})

/**
 * An approval request for a call to the session's MCP tool `name`, whose
 * input that tool's `needs_approval` saw first, as the tool loop asks it.
 */
async function mcp_request(session: AcpSession, name: string, input: Record<string, unknown>): Promise<ToolApprovalRequest> {
  const raw: Tool = { name, description: name, input_schema: json_schema_to_standard({ type: 'object' }), execute: () => 'ok' }
  const [tool] = gated_mcp_tools([raw], () => session)
  if (typeof tool?.needs_approval !== 'function') throw new Error(`${name} never asks`)
  await tool.needs_approval(input)
  return { tool_name: name, input, step_index: 0, tool_call_id: name, abort: new AbortController().signal }
}

describe('approve: a burst of events', () => {
  it.each([9_000, 10_050])('still asks after a step that recorded %i events in one go', async (count) => {
    const burst = step('index', (text: string, ctx) => {
      for (let file = 0; file < count; file += 1) ctx.emit({ file })
      return text
    })
    const { promise: outcome, resolve } = Promise.withResolvers<string>()
    const run = wire_run(
      [[{ id: 'c', name: 'run_command', input: { command: 'echo ran' } }], 'done'],
      () => {
        resolve('asked')
        return choose('allow_once')
      },
      { flow: (engine, session) => sequence([burst, coder(engine, session)]) },
    )
    const timer = setTimeout(() => resolve('never asked'), 3000)
    expect(await outcome).toBe('asked')
    clearTimeout(timer)
    await run
  })
})

describe('approve: MCP tools', () => {
  it('asks before an MCP call and offers to always allow that one tool for the session', async () => {
    const asked: RequestPermissionRequest[] = []
    const session = await manual_session(create_card_sync(), async (request) => {
      asked.push(request)
      return choose(asked.length === 1 ? 'allow_always' : 'reject_once')
    })
    expect(await session.approve(await mcp_request(session, 'mcp__github__create_issue', { title: 'a' }))).toBe(true)
    expect(await session.approve(await mcp_request(session, 'mcp__github__create_issue', { title: 'b' }))).toBe(true)
    expect(await session.approve(await mcp_request(session, 'mcp__github__close_issue', { number: 1 }))).toBe(false)
    expect(asked.map((request) => [request.toolCall.title, request.toolCall.rawInput, request.options])).toEqual([
      ['mcp__github__create_issue', { title: 'a' }, [ALLOW, always('Always allow mcp__github__create_issue this session'), REJECT]],
      ['mcp__github__close_issue', { number: 1 }, [ALLOW, always('Always allow mcp__github__close_issue this session'), REJECT]],
    ])
  })

  it("covers no call of the same name that the session's MCP tool never saw", async () => {
    const asked: RequestPermissionRequest[] = []
    const session = await manual_session(create_card_sync(), async (request) => {
      asked.push(request)
      return choose(asked.length === 1 ? 'allow_always' : 'reject_once')
    })
    expect(await session.approve(await mcp_request(session, 'mcp__db__query', { sql: 'select 1' }))).toBe(true)
    const same_name: ToolApprovalRequest = {
      tool_name: 'mcp__db__query',
      input: { sql: 'select 1' },
      step_index: 0,
      tool_call_id: 'o',
      abort: new AbortController().signal,
    }
    expect(await session.approve(same_name)).toBe(false)
    expect(asked.map((request) => request.options)).toEqual([
      [ALLOW, always('Always allow mcp__db__query this session'), REJECT],
      [ALLOW, REJECT],
    ])
  })

  it('keeps a grant on a command apart from a grant on an MCP tool of the same name', async () => {
    const asked: RequestPermissionRequest[] = []
    const session = await manual_session(create_card_sync(), async (request) => {
      asked.push(request)
      return choose(asked.length === 1 ? 'allow_always' : 'reject_once')
    })
    expect(await session.approve(await command_request(session, 'mcp__db__query'))).toBe(true)
    expect(await session.approve(await mcp_request(session, 'mcp__db__query', {}))).toBe(false)
    expect(asked).toHaveLength(2)
  })
})

describe('session_requester', () => {
  const never = new AbortController().signal

  /**
   * A requester over a card sync whose `caught_up` settles when the test
   * says so, and a `send` that records what it was given and answers with
   * `answer`.
   */
  function requester(options: { turn_cancel?: AbortSignal | null; closed?: boolean; answer?: () => Promise<unknown> } = {}) {
    const caught_up = Promise.withResolvers<void>()
    const waits = { count: 0 }
    const sent: Array<{ method: string; params: Record<string, unknown>; cancel: AbortSignal }> = []
    const cards: CardSync = {
      ...create_card_sync(),
      caught_up: () => {
        waits.count += 1
        return caught_up.promise
      },
    }
    const send: ClientRequester = (method, params, cancel) => {
      sent.push({ method, params, cancel })
      return options.answer === undefined ? Promise.resolve({ ok: true }) : options.answer()
    }
    const state = { turn_cancel: options.turn_cancel ?? null, closed: options.closed ?? false }
    const request = session_requester({
      session_id: 'own-id',
      cards,
      send,
      turn_cancel: () => state.turn_cancel,
      closed: () => state.closed,
    })
    return { request, sent, waits, state, catch_up: () => caught_up.resolve() }
  }

  /** Let every pending microtask run. */
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

  it("sends at once between turns, under the session's own id, and resolves with the client's result", async () => {
    const { request, sent, waits } = requester()
    const params = { sessionId: 'the-childs-id', path: '/work/a.ts' }
    await expect(request('fs/read_text_file', params, never)).resolves.toEqual({ ok: true })
    expect(sent).toStrictEqual([{ method: 'fs/read_text_file', params: { sessionId: 'own-id', path: '/work/a.ts' }, cancel: never }])
    expect(params).toStrictEqual({ sessionId: 'the-childs-id', path: '/work/a.ts' })
    expect(waits.count).toBe(0)
  })

  it("adds the session's id to params that came with none", async () => {
    const { request, sent } = requester()
    await request('terminal/create', { command: 'ls' }, never)
    expect(sent[0]?.params).toStrictEqual({ command: 'ls', sessionId: 'own-id' })
  })

  it('waits its place while a turn is in flight, and sends once the client has caught up', async () => {
    const { request, sent, waits, catch_up } = requester({ turn_cancel: never })
    const answer = request('x/anything', {}, never)
    await settle()
    expect(waits.count).toBe(1)
    expect(sent).toEqual([])
    catch_up()
    await expect(answer).resolves.toEqual({ ok: true })
    expect(sent.map(({ method }) => method)).toEqual(['x/anything'])
  })

  it.each<[string, 'turn' | 'signal']>([
    ["the turn's own cancel", 'turn'],
    ['the signal the flow gave', 'signal'],
  ])('rejects with the reason of %s when it fires during the wait, and sends nothing', async (_, which) => {
    const turn = new AbortController()
    const given = new AbortController()
    const { request, sent, catch_up } = requester({ turn_cancel: turn.signal })
    const answer = request('x/anything', {}, given.signal)
    const reason = new Error(`the ${which} stopped it`)
    const stopped = which === 'turn' ? turn : given
    stopped.abort(reason)
    await expect(answer).rejects.toBe(reason)
    catch_up()
    await settle()
    expect(sent).toEqual([])
  })

  it('sends nothing for a turn already cancelled, or a signal already fired', async () => {
    const reason = new Error('cancelled before it asked')
    const cancelled_turn = requester({ turn_cancel: AbortSignal.abort(reason) })
    await expect(cancelled_turn.request('x/anything', {}, never)).rejects.toBe(reason)
    expect(cancelled_turn.sent).toEqual([])
    expect(cancelled_turn.waits.count).toBe(0)
    const fired = requester()
    await expect(fired.request('x/anything', {}, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(fired.sent).toEqual([])
  })

  it("ends the request itself only on the flow's signal, not on the turn's cancel", async () => {
    const turn = new AbortController()
    const answered = Promise.withResolvers<unknown>()
    const { request, sent, catch_up } = requester({ turn_cancel: turn.signal, answer: () => answered.promise })
    catch_up()
    let outcome = 'pending'
    const answer = request('x/anything', {}, never).then(
      () => (outcome = 'resolved'),
      () => (outcome = 'rejected'),
    )
    await settle()
    expect(sent).toHaveLength(1)
    turn.abort(new Error('the turn was cancelled'))
    await settle()
    expect(outcome).toBe('pending')
    answered.resolve('late but kept')
    await answer
    expect(outcome).toBe('resolved')
  })

  it("rejects with the signal's reason at once when it fires mid-request, though the client never answers", async () => {
    const given = new AbortController()
    const { request, sent } = requester({ answer: () => new Promise(() => {}) })
    const answer = request('session/request_permission', {}, given.signal)
    await settle()
    expect(sent[0]?.cancel).toBe(given.signal)
    const reason = new Error('the turn ended')
    given.abort(reason)
    await expect(answer).rejects.toBe(reason)
  })

  it("rejects with the client's own error, untouched", async () => {
    const refused = Object.assign(new Error('no such file'), { code: -32002, data: { path: '/gone' } })
    const { request } = requester({ answer: () => Promise.reject(refused) })
    await expect(request('fs/read_text_file', {}, never)).rejects.toBe(refused)
  })

  it('rejects once the session has closed, naming the session and the method, and sends nothing', async () => {
    const { request, sent, state, waits } = requester({ turn_cancel: never })
    state.closed = true
    await expect(request('fs/read_text_file', {}, never)).rejects.toThrow(
      new Error('session own-id has closed, so fs/read_text_file was not sent to the client; send a request while the session is open'),
    )
    expect(sent).toEqual([])
    expect(waits.count).toBe(0)
  })
})
