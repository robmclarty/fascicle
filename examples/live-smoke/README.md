# live-smoke

The manual release check against real providers. One tool-using model call
runs against each backend that answers, once without streaming and once with
it, and every result is held to the same list of checks.

![Terminal output of the live-smoke example](./screenshot.png)

## What It Teaches

The test suite never reaches the network, so it can't tell you whether a
provider still speaks the wire format that Fascicle expects. This example can.
It sends one prompt (the temperature in Vancouver) to a `model_call` that has
a single tool, `get_weather`. The tool is an in-memory lookup that always says
11°C for Vancouver, so the only thing under test is the provider wire: how the
request is mapped, the round trip of the tool call, the shape of the streamed
chunks, and the usage and cost numbers.

It covers three backends:

- `openrouter`, the hosted OpenAI-compatible chat endpoint.
- `ollama`, over the daemon's own `/api/chat` endpoint, not the `/v1`
  compatibility route, because `/api/chat` carries the `options`,
  `keep_alive`, and `think` settings that the compatibility route hides.
- `lmstudio`, LM Studio's OpenAI-compatible server over raw HTTP.

A backend is skipped when its key is missing or its server doesn't answer, and
a skip is reported as not run, never as a failure. The process exits non-zero
when a backend that ran had a failing check, and also when no backend ran at
all, because a check that ran nothing proved nothing.

Use this after you change a provider adapter, and before a release.

## What You Need

Any of these. The ones you don't have are skipped.

- `OPENROUTER_API_KEY`, exported or set in the root `.env`.
- An Ollama daemon with a tool-capable model pulled. The default model is
  `qwen3.6:latest`.
- An LM Studio server with a tool-capable model loaded. The default model is
  `qwen/qwen3-4b`.

OpenRouter defaults to `openai/gpt-4o-mini`, and one full run there costs a
fraction of a cent. These variables change what runs:

| Variable | Default |
| --- | --- |
| `SMOKE_ONLY` | every backend (takes a comma list of `openrouter`, `ollama`, `lmstudio`) |
| `SMOKE_OPENROUTER_MODEL` | `openai/gpt-4o-mini` |
| `SMOKE_OPENROUTER_TRANSPORT` | `native` (or `ai_sdk`) |
| `SMOKE_OLLAMA_BASE_URL` | `http://localhost:11434` |
| `SMOKE_OLLAMA_MODEL` | `qwen3.6:latest` |
| `SMOKE_OLLAMA_TRANSPORT` | `native` (or `ai_sdk`) |
| `SMOKE_LMSTUDIO_BASE_URL` | `http://localhost:1234/v1` |
| `SMOKE_LMSTUDIO_MODEL` | `qwen/qwen3-4b` |
| `SMOKE_LMSTUDIO_TRANSPORT` | `native` (or `ai_sdk`) |

## Flow

The flow under test is the one `model_call`. The rest is the program around
it, which probes each backend and checks every result.

```text
live-smoke          the program: probe every backend, then run its cells
├─ probe            no key or no server skips a backend, never fails it
└─ cell             for each backend that answered, non-streamed then streamed
   ├─ model_call    the flow under test, a tool loop of up to 4 steps
   │  └─ get_weather  in-memory lookup, so only the provider wire is live
   └─ check_cell    tool output, finish reason, usage, cost, stream chunks
```

## How to Run

```bash
pnpm exec tsx --env-file=.env examples/live-smoke/main.ts
SMOKE_ONLY=ollama pnpm exec tsx examples/live-smoke/main.ts
SMOKE_ONLY=ollama SMOKE_OLLAMA_TRANSPORT=ai_sdk pnpm exec tsx examples/live-smoke/main.ts
```

The first form needs a `.env` file at the repo root, and Node stops if it's
missing. The second runs only the local Ollama backend, which needs no key, on
its default native transport. The third runs the same backend through the AI
SDK instead, which is how you check that the old path still works.

## What You'll See

One block per cell, marked `PASS` or `FAIL`, with the model's answer, the tool
call it made, the finish reason, usage, and cost. Streamed cells add a count
of each chunk kind. A backend that didn't answer gets a `SKIP` line with the
reason, and the last line says whether every cell that ran was green.

## Read Next

- [docs/providers.md](../../docs/providers.md) covers each backend and its
  settings.
- [Lesson 6, Going Live](../../docs/learn/06-going-live.md) moves a flow from
  the stub engine to a real provider.
