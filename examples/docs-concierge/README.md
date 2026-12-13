# docs-concierge

Grounded question answering over a local folder of markdown docs. It finds the
relevant passages, answers with numbered citations, and prefers saying "I
don't know" over being confidently wrong. It is a worked example of the
[blueprint](../../docs/blueprint.md)'s **model-proposes, code-decides**
pattern.

![Terminal output of the docs-concierge example](./screenshot.png)

## What It Teaches

Use this when a model's answer has to be backed by sources, and a wrong answer costs more than no answer. The model proposes an answer, and plain code decides whether to let it through.

- **A one-way abstention gate.** The model proposes `{ abstain, confidence,
  answer, citations }`; a pure function ([`gate.ts`](./src/gate.ts)) has the
  final say and can only narrow toward abstention: model abstained, nothing
  retrieved, confidence too low, no citation resolves, or empty answer. Every
  reason is data, and the whole policy is testable without a model.
- **Citations by passage number.** A small model cannot misspell an index;
  the gate resolves numbers back to real sources deterministically and drops
  the invalid ones.
- **`define_agent` as the stage.** The answerer is a markdown prompt plus a
  zod schema folded through `fascicle/agents`
  ([`stages/answerer.ts`](./src/stages/answerer.ts)); `build_prompt`
  delegates to `messages.ts`, and the step returns the validated assessment
  directly.
- **A ports-and-adapters retriever.** The bundled retriever
  ([`services/retriever.ts`](./src/services/retriever.ts)) is a keyword
  scorer over [`docs/`](./docs/), so the example runs with no external
  services; the `Retriever` port is where a vector store, search API, or MCP
  server plugs in without touching the flow.

## Flow

```text
chain
├─ question     privacy screen: scrub emails and long numbers (pure)
├─ passages     retrieve top k passages through the Retriever port
├─ assessment   propose an answer that cites passages by number
│  └─ answerer  the only model boundary: markdown prompt plus schema
└─ output       step
```

The `output` row is the gate: pure code that can only narrow the model's answer
toward abstention, never widen it.

## What You Need

You can try the example with nothing, and a real run needs one of three providers. The provider comes from `--provider` or from the `FASCICLE_PROVIDER` environment variable, and the flag wins. The default is `anthropic`.

| Provider | What you need | Default model |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6` |
| `ollama` | A running Ollama, and the model pulled with `ollama pull llama3.1:8b` | `llama3.1:8b` |
| `claude_cli` | The `claude` command, signed in with a Claude subscription (no key) | `sonnet` (the CLI's own name) |

Set `FASCICLE_MODEL_ANSWERER` to use another model on any provider. `OLLAMA_BASE_URL` points at an Ollama that isn't on `localhost:11434`.

## How to Run

```sh
# no network: canned model response through the real flow, retriever, and gate
pnpm --filter @repo/example-docs-concierge ask:stub

# a real model call, on any of the three providers
ANTHROPIC_API_KEY=... pnpm --filter @repo/example-docs-concierge ask -- "Who can delete a project?"
pnpm --filter @repo/example-docs-concierge ask -- --provider ollama "How does the daily digest work?"
pnpm --filter @repo/example-docs-concierge ask -- --provider claude_cli "How do exports work?"

# point it at your own docs
pnpm --filter @repo/example-docs-concierge ask -- --docs ~/my-project/docs --json "How do I configure retries?"
```

## What You'll See

An answer with its numbered citations and a confidence, or an abstention with the reason (the screenshot above shows a grounded answer). An abstention is a successful run (exit 0): "no confident answer" is this agent's second-best outcome, not a failure.

## Extending It

Delivery to a chat channel or ticket system belongs in the shell (or a
service it calls) after `run` returns, keyed off the typed `Outcome`; the
flow does not change to gain a new destination. To raise or lower the bar,
pass `gate: { min_confidence }` through `FlowEnv`.

## Read Next

- [docs/blueprint.md](../../docs/blueprint.md) describes the model-proposes, code-decides pattern in general.
- [Lesson 5, The Model Is Just Another Step](../../docs/learn/05-the-model-is-a-step.md) teaches the schema-mode call that the answerer makes.
- [change-triage](../change-triage/) is the sibling example, where code raises the model's score instead of narrowing its answer.
