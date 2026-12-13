# live-smoke

**What it teaches:** how to check a provider's real wire, meaning the requests, the tool calls, the streamed chunks, and the usage and cost numbers, by running one flow against each live backend.

**Use this when** you change a provider adapter, or before a release. It is a manual check, so it is not part of the test suite.

![Terminal output of the live-smoke example](./screenshot.png)

The example runs one tool-loop flow, streamed and not streamed, against three backends: `openrouter` (a hosted OpenAI-compatible chat endpoint), `ollama` (the daemon's own `/api/chat` endpoint, not the `/v1` compatibility route), and `lmstudio` (LM Studio's OpenAI-compatible server, over raw HTTP). The tool is a deterministic lookup held in memory, so the only network under test is the provider wire itself.

Each backend is gated on availability. A backend whose key is missing, or whose daemon does not answer, is skipped and reported as not run. It is never reported as failed, because the gate is "green where backends are available." The process exits with a non-zero status if a backend that ran had a failing cell. It also exits non-zero if no backend was available at all, because a gate that ran nothing has proved nothing.

## What You Need

Any subset of these. Missing backends are skipped.

- `OPENROUTER_API_KEY`, exported or set in the root `.env`.
- An Ollama daemon with a tool-capable model pulled. The default is `qwen3.6:latest`.
- An LM Studio server with a tool-capable model loaded.

`SMOKE_ONLY` narrows the run to named backends. The `SMOKE_*_MODEL`, `SMOKE_*_BASE_URL`, and `SMOKE_*_TRANSPORT` variables override the defaults. The header comment in [main.ts](./main.ts) lists them all.

## Flow

```text
live-smoke            openrouter, ollama, and lmstudio, narrowed by SMOKE_ONLY
├─ probe              no key or no daemon skips a backend, never fails it
└─ cell               each backend that answered, non-streamed then streamed
   ├─ model_call      the whole flow under test, a tool loop of up to 4 steps
   │  └─ get_weather  in-memory lookup, so only the provider wire is live
   └─ check_cell      tool output, finish reason, usage, cost, stream chunks
```

## Run

```bash
pnpm exec tsx --env-file=.env examples/live-smoke/main.ts
```

## Read Next

- [Providers](../../docs/providers.md): each backend and its settings.
- [Lesson 6: Going Live](../../docs/learn/06-going-live.md).
