# stdio-agent

A Fascicle flow that runs as a child process. A parent program starts
[main.ts](./main.ts), writes one JSON value to its standard input, and reads
one JSON result back from its standard output. `run_stdio` from
`fascicle/stdio` does the plumbing.

![Terminal output of the stdio-agent example](./screenshot.png)

## What It Teaches

Use this when another program starts your agent as a subprocess (a shell
script, an editor, a CI job, a harness of your own) and needs a contract it
can rely on. Standard output carries exactly one JSON document and nothing
else, because `run_stdio` sends the trajectory and any stray `console.log` to
standard error. The exit code is the verdict: 0 means the result on standard
output is the answer, 1 means the flow failed, and 2 means something broke the
contract (input that isn't JSON or fails `input_schema`, or a result that fails
`output_schema`). On a non-zero exit, the last line on standard error is the
failure as one JSON object, with the stage where it happened, so the parent
can read why.

The steps here are deterministic stubs. A real agent puts `model_call` steps in
the same shape and passes its engine to `run_stdio` as `engine`, so the engine
is disposed of before the process exits.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

```text
sequence        the flow that run_stdio feeds from stdin and writes to stdout
├─ parallel     draft two headlines for the topic at once
│  ├─ punchy    a punchy headline, a stub for a model call
│  └─ measured  a measured headline, a stub for a model call
└─ synthesize   lead with the punchy draft and keep both as candidates
```

## How to Run

```bash
echo '{"topic":"flaky tests"}' | pnpm exec tsx examples/stdio-agent/main.ts; echo $?
echo 'not json' | pnpm exec tsx examples/stdio-agent/main.ts; echo $?
```

## What You'll See

The first run prints `{ headline, candidates }` on standard output and exits 0.
Your terminal also shows the trajectory, one JSON event per line, because
standard error goes there too. Add `2>/dev/null` to hide it, as the screenshot
does. The second run never reaches the flow. It prints the failure, with
`"stage":"parse"`, and exits 2.

## Read Next

- [docs/embedding-under-a-harness.md](../../docs/embedding-under-a-harness.md) covers the contract in full: exit codes, the failure line, and the trajectory on standard error.
- [docs/api-reference.md](../../docs/api-reference.md#stdio-agent-contract-fasciclestdio) lists `run_stdio` and its options.
