# change-triage

Release-risk triage for a change set: you give it a unified diff, and it gives
back a scored, banded risk report. It is a worked example of the
[blueprint](../../docs/blueprint.md)'s hybrid pattern, which runs
**deterministic detectors first, one schema-mode model call second, and then
applies a floor that the model can't undercut**.

![Terminal output of the change-triage example](./screenshot.png)

## What It Teaches

Use this when a model's judgment is useful but you don't want it to have the last word. Code does the work that code can do reliably, the model adds what only a model can see, and code decides the final score.

![An airport security belt screening a change](../../docs/images/examples/change-triage.svg)

*Detectors run first, the model reads only the screened diff, and the score floor in code holds the final score above anything the model can argue for.*

- **Deterministic plus model.** Seven regex detectors run over every file for
  zero tokens, and they can't hallucinate ([`signals.ts`](./src/signals.ts)).
  The single `model_step` then corroborates and extends what they found.
- **The score floor.** Hard signals (auth change, secret material, migration)
  impose a minimum score in code ([`floor.ts`](./src/floor.ts)), and the band
  is always derived from the floored score, so the report can never disagree
  with the evidence. Code raises the score, so the model can't argue it down.
- **A privacy screen on the model's view.** Fixture/seed/snapshot content
  never reaches the model; detectors already scored it, and the report
  discloses every withheld path ([`screen.ts`](./src/screen.ts)).
- **Blueprint layout end to end**: one composition layer
  ([`flow.ts`](./src/flow.ts)) in Fascicle vocabulary only, a markdown system
  prompt with frontmatter ([`src/prompts/assessor.md`](./src/prompts/assessor.md)),
  one `create_engine` site, state threaded as a typed record by `chain` (no
  declared state shape, no key constants, no reader casts), stub-engine tests
  through the real `run()`, and the blueprint's [ast-grep rules](./rules/)
  wired up.

## Flow

```text
chain
├─ files             parse the unified diff into files (pure)
├─ signals           detect risk signals in the full diff (pure, zero tokens)
├─ screened          privacy screen: withhold fixtures, seeds, and snapshots
├─ assessment        ask the assessor to score the screened diff
│  └─ assessor_call  the only model boundary: score, confidence, factors
└─ output            step
```

The `output` row is where the score floor lives: it raises the model's score to
the highest floor any hard detector signal imposes, derives the band from the
floored score, and merges the factors, all in pure code.

## What You Need

You can try the example with nothing, and a real run needs one of three providers. The provider comes from `--provider` or from the `FASCICLE_PROVIDER` environment variable, and the flag wins. The default is `anthropic`.

| Provider | What you need | Default model |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6` |
| `ollama` | A running Ollama, and the model pulled with `ollama pull qwen2.5-coder:7b` | `qwen2.5-coder:7b` |
| `claude_cli` | The `claude` command, signed in with a Claude subscription (no key) | `sonnet` (the CLI's own name) |

Set `FASCICLE_MODEL_ASSESSOR` to use another model on any provider. The Ollama default is a small coder model, and any instruct model that you have pulled works too (run `ollama pull <name>`, then set the variable to that name). `OLLAMA_BASE_URL` points at an Ollama that isn't on `localhost:11434`.

## How to Run

```sh
# no network: canned model response, real detectors + floor + report
pnpm --filter @repo/example-change-triage triage:stub

# a real model call, on any of the three providers
ANTHROPIC_API_KEY=... pnpm --filter @repo/example-change-triage triage -- --diff fixtures/risky.patch
pnpm --filter @repo/example-change-triage triage -- --diff fixtures/risky.patch --provider ollama
pnpm --filter @repo/example-change-triage triage -- --diff fixtures/risky.patch --provider claude_cli

# CI-style gate: nonzero exit when the band reaches the threshold
pnpm --filter @repo/example-change-triage triage -- --diff fixtures/risky.patch --fail-on high
```

## What You'll See

A report with a score, a band, the factors that produced them, and the list of paths that were withheld from the model (the screenshot above is the stub run). The report markdown, a result JSON, and the trajectory JSONL land under `.runs/<run-id>/`.

## Extending It

The flow takes `{ label, diff }`; where the diff comes from is the shell's
business. To triage a pull request, resolve the diff with your forge's CLI in
`main.ts` (or a `services/` module) and pass it in unchanged. Delivery (a PR
comment, a check run, a label) belongs after `run` returns, keyed off the
typed `TriageReport`.

## Read Next

- [docs/blueprint.md](../../docs/blueprint.md) describes the layout and the hybrid pattern in general.
- [Lesson 5, The Model Is Just Another Step](../../docs/learn/05-the-model-is-a-step.md) teaches the schema-mode call, and [lesson 10, Test without a Network](../../docs/learn/10-test-without-a-network.md) teaches the stub engine that the tests use.
- [docs-concierge](../docs-concierge/) is the sibling example, where code narrows the model's answer instead of raising its score.
