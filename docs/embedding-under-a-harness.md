# Embedding under a Harness

[Writing a harness](./writing-a-harness.md) covers Fascicle as the *parent*, where your program owns argv, wiring, and the run. This guide is the mirror image, Fascicle as the *child*: some other program spawns your agent as a single-shot subprocess, writes JSON to its stdin, and reads one JSON result from its stdout. Deterministic parent CLIs, plugin seams, CI steps, and anything else that speaks JSON-over-stdio all have this shape.

The whole contract is one call, `run_stdio` from `fascicle/stdio`.

![A pneumatic tube post office for stdin, stdout, and stderr](./images/pneumatic-tubes.svg)

*Under `run_stdio`, stdout carries exactly one result, everything else goes out on stderr, and the exit code is the verdict.*

## Stdout Belongs to Your Caller

When your process is somebody's child, the streams have fixed jobs:

| Channel | Job |
| --- | --- |
| stdin | the input, JSON, read to EOF |
| stdout | the result envelope, exactly one JSON document, nothing else |
| stderr | trajectory, progress, errors (JSONL) |
| exit code | the verdict |

A stray line on stdout corrupts the parent's parse, and the run still exits 0. So `run_stdio` moves `console.log`, `console.info`, `console.debug`, `console.dir`, and `console.dirxml` to stderr for the life of the process, as `serve_acp` does. `execute_stdio` leaves the console alone, because it doesn't own the process. Neither one can catch a write that goes straight to `process.stdout`, so route everything else that a human or a log collector should see to stderr or to a file, because the result is the only bytes on stdout.

Key rules:

- Prefer `ctx.emit` to `console.log` in flow code. A console line lands on stderr between the trajectory's events, where a reader of that trajectory skips it (see [Trajectory on Stderr](#trajectory-on-stderr)), so `ctx.emit` is how a flow reports what a trajectory reader should see.
- Trajectory defaults to `stderr_logger()` under `run_stdio`; you don't have to wire anything to be stream-clean.
- If a dependency writes straight to `process.stdout`, that's a bug in this context. Wrap or silence it.

## `run_stdio`

Your entry point stays yours, and Fascicle still ships no generic runner CLI. You call `run_stdio` from your own file:

<!-- snippet: check -->
```ts
import { z } from 'zod'
import { step } from 'fascicle'
import { run_stdio } from 'fascicle/stdio'

const input_schema = z.object({ topic: z.string() })
const output_schema = z.object({ headline: z.string() })

const flow = step('headline', ({ topic }: { topic: string }) => ({
  headline: `about ${topic}`,
}))

void run_stdio(flow, { input_schema, output_schema })
```

It runs in a fixed order: read stdin to EOF, `JSON.parse`, validate against `input_schema` when you gave one, `run(flow, input, ...)`, validate the result against `output_schema` when you gave one, dispose the engine, write the serialized result as the only bytes on stdout, and exit.

Options:

- `input_schema` / `output_schema` (optional, any Standard Schema such as zod): a mismatch in either direction is a contract violation, exit 2. Schema transforms apply, so the flow receives the parsed input and the parent receives the validated output.
- `engine` (optional, anything that has a `dispose(): Promise<void>`): disposed on every path before the process exits, success or failure.
- `trajectory` (optional): defaults to `stderr_logger()`.
- `abort` (optional `AbortSignal`): composes with the signal handlers, same as `RunOptions.abort`.

Signal handlers stay installed, which is the runner's default, because a single-shot child has to die when the parent forwards SIGINT.

Key rules:

- Don't set `install_signal_handlers: false` here, because the parent forwards signals and expects the child to exit.
- The engine is disposed before stdout is written. If teardown fails, the process exits 1 with no stdout rather than handing the parent a result it might trust from a process that couldn't clean up.
- Need the outcome as a value instead of an exit (tests, embedding one level deeper)? `execute_stdio` is the same contract over injected io.

## Exit Codes

| Code | Meaning |
| --- | --- |
| 0 | the result on stdout is authoritative |
| 1 | flow failure: a step threw, the run was aborted (forwarded SIGINT/SIGTERM), or teardown or delivery failed |
| 2 | contract violation: unparseable stdin, a schema mismatch in either direction, or an unserializable result |

The invariant you can build a parent on is that **exit 0 if and only if stdout carries an authoritative result.** The 0/1/2 split matches the `fascicle-viewer` CLI convention, one scheme across the toolchain.

## Machine-Readable Failure

On exit 1 or 2, stdout carries nothing and the *last* stderr line is a single JSON object:

```ts
type StdioFailure = {
  error: string
  stage?: 'read' | 'parse' | 'validate_input' | 'run'
    | 'validate_output' | 'serialize' | 'write' | 'dispose'
  cause?: unknown // zod issues for schema failures; { name, message, path? } for thrown errors
}
```

A parent that wants the detail takes the tail line (`tail -n 1` on captured stderr), and a human watching the stream just sees it as the final log line. Consuming it is optional, and the exit code alone is a complete verdict.

## Trajectory on Stderr

`stderr_logger` (from `fascicle/adapters`) writes the same JSONL wire format as `filesystem_logger`, so captured stderr *is* a trajectory file:

```bash
echo '{"topic":"flaky tests"}' | pnpm exec tsx examples/stdio-agent/main.ts 2> events.jsonl
pnpm fascicle-viewer events.jsonl
```

The console shares that stream. A line that the flow logs lands between the events, and the viewer skips each one with a `skipped malformed line` warning, so a chatty flow's capture still loads but floods your terminal. That's why `ctx.emit`, which travels as an event, is the way to report what you want to see in the trajectory.

To keep a durable copy alongside the live stream, tee:

```ts
import { filesystem_logger, stderr_logger, tee_logger } from 'fascicle/adapters'

const trajectory = tee_logger(stderr_logger(), filesystem_logger({ output_path: 'run.jsonl' }))
```

## Sessions vs Single-Shot

Your flow can be reached in four ways, and the right one depends on who or what is calling it. Pick by whatever spawns you or connects to you.

| The caller is | Use | What you get |
| --- | --- | --- |
| A parent that wants `exec → result → exit`, with no protocol state | `run_stdio` | One JSON in, one JSON out, then the process exits. This page covers it. |
| An MCP host (a client that lists tools and calls them) | `serve_flow` from `fascicle/mcp` | A *session*: JSON-RPC framing, an initialize handshake, tool-shaped calls, and a long-lived process. |
| An editor that starts your program as its stdio parent (Zed, say) | `serve_acp` from `fascicle/acp` | A long-lived chat session over stdio, with streamed text, tool cards, and saved threads. |
| Another agent or service on the network | `serve_a2a` from `fascicle/a2a` | An HTTP endpoint that takes tasks from a caller, where each task is a durable run. |

`run_stdio` is the only one of the four with no session, which is why it fits a plain script runner or a batch job. The other three keep a conversation going, so they suit a caller that sends more than one message. [protocols.md](./protocols.md) compares MCP, ACP, and A2A side by side and says when to pick each.

## Checklist

Everything in the [writing-a-harness checklist](./writing-a-harness.md#checklist) still applies. On top of it:

- [ ] Nothing writes to stdout except `run_stdio` itself.
- [ ] The flow's input and output have zod schemas, passed as `input_schema` / `output_schema`.
- [ ] The engine (if any) is passed to `run_stdio` so it's disposed before exit.
- [ ] The parent's retry logic distinguishes exit 1 (retryable flow failure) from exit 2 (fix the caller or the flow first).

The reference agent is [`examples/stdio-agent/main.ts`](../examples/stdio-agent/main.ts), with schema in, two candidates in parallel plus a synthesize step, schema out, ~30 lines.
