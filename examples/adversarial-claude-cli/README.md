# adversarial-claude-cli

**What it teaches:** a builder and a critic that take turns on a plan, where the critic's verdict must match a schema, and the loop ends when the critic passes it.

**Use this when** you have a Claude subscription and want a model to check its own draft against a strict checklist.

![Terminal output of the adversarial-claude-cli example](./screenshot.png)

A PRD (product requirements document, the written spec for a feature) goes in, and an implementation plan comes out. A builder step turns the PRD into a draft plan. A critic step checks the draft against a zod-validated verdict schema. When the critic fails a draft, the builder gets the original PRD, the previous draft, and the critic's notes for the next round. The loop runs up to `max_rounds` times, or until the critic returns `verdict: 'pass'`.

Two layers are worth knowing about. `model_step` accepts a string or a list of messages, but the `adversarial` primitive hands the build step an object (`{ input, prior?, critique? }`). So a `compose_build_prompt` step sits in front of `model_step` and flattens that object into one prompt string. The critic returns structured output through `--json-schema`: the CLI provider turns `critique_schema` into JSON Schema, sends it, and parses the reply. If the reply fails, the provider tries one automatic repair. A second failure throws `schema_validation_error`.

## What You Need

A Claude subscription, with the `claude` command on your PATH and `claude auth login` already run. No API key is needed. Without a subscription, try [adversarial-build](../adversarial-build/) (no model at all) or [ollama-chat](../ollama-chat/).

## Flow

```text
adversarial                       compose: a PRD in, a critic-approved plan out
└─ loop                           up to 3 rounds, until the critic passes
   ├─ scope                       one build round: a new or revised draft
   │  ├─ stash                    keep the loop state for later in the round
   │  │  └─ snapshot              pass the state through unchanged
   │  ├─ to_build_input           give build the PRD, last draft, and notes
   │  ├─ sequence                 the build step: prompt first, then the model
   │  │  ├─ compose_build_prompt  pure: flatten the record into one prompt
   │  │  └─ build                 claude_cli sonnet drafts or revises the plan
   │  └─ use                      fold the new draft into the state
   └─ guard  scope                critique the draft and decide whether to stop
      ├─ stash                    keep the loop state for later in the round
      │  └─ snapshot              pass the state through unchanged
      ├─ extract_candidate        pull the draft out of the state
      ├─ critic                   claude_cli haiku returns a zod-checked verdict
      └─ use                      stop on pass, keep the notes for next round
```

Everything except the build `sequence` and the `critic` step is plumbing that `adversarial` builds from core primitives.

## Run

```bash
pnpm exec tsx examples/adversarial-claude-cli/main.ts
pnpm exec tsx examples/adversarial-claude-cli/main.ts "your PRD here"
```

## Read Next

- [Deliberation as composition](../../docs/deliberation-as-composition.md): loops that critique their own output.
- [Providers](../../docs/providers.md): the `claude_cli` provider.
- [Lesson 9: Many Ways to Think](../../docs/learn/09-many-ways-to-think.md).
