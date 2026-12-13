# ollama-chat

**What it teaches:** how two model calls chain into one flow, using a model that runs on your own machine through Ollama.

**Use this when** you want a real model and no API key, or you want to try a local model.

![Terminal output of the ollama-chat example](./screenshot.png)

The `ollama` provider talks straight to the Ollama daemon's own `/api/chat` endpoint, so there is nothing extra to install. The flow has two model steps in a row: one drafts a paragraph, and the other rewrites it.

## What You Need

[Ollama](https://ollama.com) running at `OLLAMA_HOST` (default `http://localhost:11434`), and a model pulled. The default model is `llama3.2:3b` (about 2 GB on disk). To run a different model, pull it and set `OLLAMA_MODEL`.

## Flow

```text
sequence   two local ollama calls over /api/chat, no API key
├─ draft   write a two-sentence first draft of the topic
└─ refine  rewrite the draft to be more concrete and specific
```

## Run

```bash
ollama pull llama3.2:3b
pnpm exec tsx examples/ollama-chat/main.ts
OLLAMA_MODEL=qwen2.5-coder:7b pnpm exec tsx examples/ollama-chat/main.ts
```

The second form points the example at any other model you already have pulled.

## Read Next

- [Providers](../../docs/providers.md): the Ollama provider and its settings.
- [Lesson 5: The Model Is Just Another Step](../../docs/learn/05-the-model-is-a-step.md).
