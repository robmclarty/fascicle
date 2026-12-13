# a2a-agent

One flow served as an agent over the
[Agent2Agent (A2A)](https://a2a-protocol.org) protocol, and a second flow that
calls it. The served agent writes release notes. It drafts them, stops at a
gate to ask whether to publish, and publishes once someone says yes. Halfway
through, the example shuts the agent down and serves it again, and the task
that was waiting for its answer is still there.

![Terminal output of the a2a-agent example](./screenshot.png)

## What It Teaches

Use this when one agent hands work to another over the network, and the work
has to stop and wait for an answer that may not come until after the agent has
restarted.

An A2A task is a durable run. `serve_a2a` keeps the runs in one store and the
task records in another, and here both live in one SQLite file in a temporary
directory, so a new server can read them back:

1. `serve_a2a` serves the notes flow on a free local port, with `sqlite_store`
   holding its runs and `sqlite_task_store` holding its task records.
2. The caller is a flow of its own, driven by `durable` over `memory_store`.
   Its `a2a_step` asks the agent for notes on v1.2. The agent's question comes
   back as a gate on the caller's own run, so both sides are now waiting.
3. The example closes the server and serves the same flow again over the same
   file. The new server reads the task back, and it's still waiting for its
   answer.
4. The caller resumes its run with `{ approved: true }`. The answer goes to the
   task that the first server opened, and the second server finishes it.

The draft sits inside a `checkpoint`, so the answer in step 4 doesn't pay for
it a second time.

Every step is a deterministic stub, and the only network is localhost. Pass
`--model` to have a model draft the notes instead. It uses OpenRouter unless
`--provider` names another provider, and
[`../acp-agent/engines.ts`](../acp-agent/engines.ts) lists the providers and
the key that each one reads.

## What You Need

Nothing but pnpm and Node 24 or newer for the default run. With `--model`, the
provider's key has to be exported in your shell, since this example doesn't
read the root `.env` (`OPENROUTER_API_KEY` for OpenRouter). `--provider ollama`
needs no key, only a running Ollama with the model pulled.

## Flow

The agent's flow:

```text
release_notes  sequence: draft release notes and publish them once they are approved
├─ checkpoint  keep the draft, so the answer never pays for it again
│  └─ draft    draft the notes, the part that would cost money
├─ approve     suspend: ask whoever sent the task whether to publish
└─ publish     publish what was approved
```

The caller's flow:

```text
sequence    ask the agent, then keep its reply
├─ notes    a2a_step: send the version, and wait out the agent's question
└─ report   keep the text of the agent's answer
```

## How to Run

```bash
pnpm exec tsx examples/a2a-agent/main.ts
pnpm exec tsx examples/a2a-agent/main.ts --model anthropic/claude-sonnet-5.5
```

## What You'll See

Each state that the task passes through, as the caller hears of it. The task
goes from working to input-required, reads back as input-required from the new
server, and then goes through working to completed once the answer arrives. The
port is a free one, so it changes from run to run.

## Read Next

- [docs/a2a.md](../../docs/a2a.md) is the guide to `serve_a2a` and `a2a_step`,
  and its section on
  [keeping tasks past a restart](../../docs/a2a.md#keeping-tasks-past-a-restart)
  covers the two stores that this example keeps in one file.
- [docs/protocols.md](../../docs/protocols.md) compares A2A with ACP and MCP.
- [docs/durable-runs.md](../../docs/durable-runs.md) covers runs that outlive a
  process, which is what an A2A task is underneath.
- [Lesson 15, Pause and Pick Up Later](../../docs/learn/15-pause-and-pick-up-later.md)
  teaches `suspend`, `checkpoint`, and `durable` step by step.
