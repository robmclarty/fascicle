# a2a-agent

**What it teaches:** how one flow serves as an agent for another flow over the [Agent2Agent (A2A)](https://a2a-protocol.org) protocol, and how a task that is waiting for an answer survives a server restart.

**Use this when** two agents or services must talk to each other, and the work can sit and wait for an answer that arrives later.

The served agent writes release notes. It drafts them, stops at a gate to ask whether to publish, and publishes once someone says yes:

1. `serve_a2a` serves the notes flow on a free local port. Its runs and its task records share one SQLite file in a temporary directory.
2. A second flow, driven by its own `durable` over `memory_store`, asks the agent for notes on v1.2 through an `a2a_step`. The agent's question comes back as a gate on the caller's own run, so both sides are now waiting.
3. The example closes the server and serves the same flow again over the same file. The new server reads the task back, still waiting for its answer.
4. The caller's run resumes with `{ approved: true }`. The answer goes to the task that the first server opened, and the second server finishes it.

The draft sits inside a `checkpoint`, so the answer in step 4 does not pay for it a second time.

Every step is a deterministic stub, and the only network is localhost. Pass `--model` to have a model draft the notes instead. It uses OpenRouter unless `--provider` names another provider. [`../acp-agent/engines.ts`](../acp-agent/engines.ts) lists the providers and the key each one reads.

## What You Need

Nothing for the default run. The `--model` option needs the key for its provider, such as `OPENROUTER_API_KEY` for OpenRouter.

## Flow

```text
release_notes  sequence: draft release notes and publish them once they are approved
├─ checkpoint  keep the draft, so the answer never pays for it again
│  └─ draft    draft the notes, the part that would cost money
├─ approve     suspend: ask whoever sent the task whether to publish
└─ publish     publish what was approved
```

## Run

```bash
pnpm exec tsx examples/a2a-agent/main.ts
pnpm exec tsx examples/a2a-agent/main.ts --model anthropic/claude-sonnet-5.5
```

The output shows each state the task passes through, as the caller hears of it:

```text
serving release-notes at http://127.0.0.1:64841
asking for notes on v1.2
  task TASK_STATE_WORKING
  task TASK_STATE_INPUT_REQUIRED
the agent asks: Waiting for input at "approve".
restarting the agent over the same file
  task TASK_STATE_INPUT_REQUIRED (read back from the new server)
answering: approved
  task TASK_STATE_WORKING
  task TASK_STATE_COMPLETED
done: Published. v1.2: faster cold starts, and the export bug is fixed.
```

## Read Next

- [A2A](../../docs/a2a.md): gates that something other than the client answers, streaming, authentication, and the stores.
- [Protocols](../../docs/protocols.md): how A2A compares with ACP and MCP.
- [Durable runs](../../docs/durable-runs.md): runs that outlive a process.
