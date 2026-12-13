# adversarial-claude-cli

A builder and a critic that take turns on an implementation plan, both run
through the `claude_cli` provider. A PRD (product requirements document, the
written spec for a feature) goes in, the builder drafts a plan, and the critic
passes or fails it against a schema. The loop ends when the critic passes a
draft or three rounds run out.

![Terminal output of the adversarial-claude-cli example](./screenshot.png)

## What It Teaches

Use this when you want a model's draft held to a strict reviewer before you
take it, and you'd rather run it on your Claude subscription than on an API
key.

The builder is `sonnet` and the critic is `haiku`. When the critic fails a
draft, the builder's next round gets the original PRD, its previous draft, and
the critic's notes, and the prompt tells it to address every point. Without a
PRD on the command line, the example plans a rate-limit middleware for a public
API.

Two details are worth knowing about:

- `model_step` takes a string or a list of messages, but `adversarial` hands
  its build step an object (`{ input, prior?, critique? }`). So a
  `compose_build_prompt` step sits in front of the model and flattens that
  object into one prompt.
- The critic's verdict has to match a zod schema (`verdict` is `pass` or
  `fail`, plus `notes`). The provider turns the schema into JSON Schema, sends
  it with `--json-schema`, and checks the reply. A reply that fails gets one
  repair attempt, and a second failure throws `schema_validation_error`, which
  the example prints with the raw text.

The critic is strict on purpose, so a run often uses all three rounds and ends
with `converged=false`. That's the loop working, and the plan it prints is the
last draft.

## What You Need

A Claude subscription, with the `claude` command on your PATH and
`claude auth login` already run. No API key is needed. Without a subscription,
try [adversarial-build](../adversarial-build/), which runs the same loop with
stubs, or [ollama-chat](../ollama-chat/) for a model on your own machine.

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

Everything except the build `sequence` and the `critic` step is plumbing that
`adversarial` builds from core primitives.

## How to Run

```bash
pnpm exec tsx examples/adversarial-claude-cli/main.ts
pnpm exec tsx examples/adversarial-claude-cli/main.ts "your PRD here"
```

## What You'll See

A line with `converged` and `rounds`, and then the last draft of the plan as
markdown.

## Read Next

- [docs/deliberation-as-composition.md](../../docs/deliberation-as-composition.md#adversarial-build-critique-repeat)
  covers `adversarial` and the loops that critique their own output.
- [docs/cli.md](../../docs/cli.md) is the guide to the `claude_cli` provider,
  and its section on
  [schema-constrained output](../../docs/cli.md#schema-constrained-output)
  covers the critic's `--json-schema` and its repair attempt.
- [Lesson 11, Build a Real Tool](../../docs/learn/11-build-a-real-tool.md#another-way-to-write-it)
  shows `adversarial` beside a draft-and-check loop written by hand.
