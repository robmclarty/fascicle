# stdio-agent

**What it teaches:** how a Fascicle flow runs as a child process that reads one JSON value from standard input and writes one JSON result to standard output.

**Use this when** another program, such as a script, an editor, or a parent harness, starts your agent as a subprocess.

![Terminal output of the stdio-agent example](./screenshot.png)

A parent program starts [main.ts](./main.ts), writes JSON to its standard input, and reads one JSON result from its standard output. Trajectory output goes to standard error. The exit code is the verdict: 0 means a result, 1 means the flow failed, and 2 means the input broke the contract.

The steps are deterministic stubs, with no engine and no network. A real agent puts `model_call` steps into the same shape, and passes its engine to `run_stdio`, so the engine is disposed of before the process exits.

## What You Need

Nothing.

## Flow

```text
sequence        the flow run_stdio feeds from stdin and writes to stdout
├─ parallel     draft two headlines for the topic at once
│  ├─ punchy    punchy headline draft, a stub for a model call
│  └─ measured  measured headline draft, a stub for a model call
└─ synthesize   lead with the punchy draft and keep both as candidates
```

## Run

```bash
echo '{"topic":"flaky tests"}' | pnpm exec tsx examples/stdio-agent/main.ts; echo $?
echo 'not json' | pnpm exec tsx examples/stdio-agent/main.ts; echo $?
```

## Read Next

- [Embedding under a harness](../../docs/embedding-under-a-harness.md): running a Fascicle agent inside another program.
- [Lesson 6: Going Live](../../docs/learn/06-going-live.md).
