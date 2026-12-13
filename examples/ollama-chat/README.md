# ollama-chat

Two model calls in a row, on a model that runs on your own machine. The first
writes a two-sentence draft about a topic, and the second rewrites the draft
to be more concrete.

![Terminal output of the ollama-chat example](./screenshot.png)

## What It Teaches

A model call is a step like any other. `model_step` wraps one call to the
engine, and `sequence([draft, refine])` feeds the draft's text to the rewrite
the same way it would feed any step's output to the next. Each step brings
its own system prompt, and the engine's defaults pick the provider and the
model, so neither step names them.

The engine uses the `ollama` provider on its `native` transport, which is
plain HTTP to the daemon's own `/api/chat` endpoint. Nothing beyond `fascicle`
needs installing, and no key is involved.

Use this when you want a real model and no API key, or you want to try a
local model before you pay for a hosted one.

## What You Need

[Ollama](https://ollama.com) running at `OLLAMA_HOST` (default
`http://localhost:11434`), with a model pulled. The default model is
`llama3.2:3b`, about 2 GB on disk. To use a different one, pull it and set
`OLLAMA_MODEL`.

## Flow

```text
sequence   two local Ollama calls over /api/chat, no API key
├─ draft   write a two-sentence first draft about the topic
└─ refine  rewrite the draft to be more concrete and specific
```

## How to Run

```bash
ollama pull llama3.2:3b
pnpm exec tsx examples/ollama-chat/main.ts
pnpm exec tsx examples/ollama-chat/main.ts "why tide tables matter to kayakers"
OLLAMA_MODEL=qwen2.5-coder:7b pnpm exec tsx examples/ollama-chat/main.ts
```

With no argument the topic is why small local models are useful for
prototyping agentic workflows. The program reads only the first argument as
the topic, so put quotes around a topic of more than one word. The last form
runs any other model that you have pulled.

## What You'll See

The topic, then the refined paragraph. The draft isn't printed, because only
the last step's output comes back from `run`. Small local models vary from run
to run, so your wording will differ from the screenshot.

## Read Next

- [docs/providers.md](../../docs/providers.md#ollama) covers the `ollama`
  provider and its settings.
- [Lesson 5, The Model Is Just Another Step](../../docs/learn/05-the-model-is-a-step.md)
  puts a model call into a flow.
- [Lesson 6, Going Live](../../docs/learn/06-going-live.md) runs a flow on a
  real provider, Ollama included.
