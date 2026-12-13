# release-notes

A whole agent in one file. It turns the output of `git log --oneline` into
release notes, and it has one model role, so the system prompt is an inline
string, the schema sits right beside it, and the flow is a single `chain` that
you read from top to bottom.

![Terminal output of the release-notes example](./screenshot.png)

## What It Teaches

Use this when your agent has one model role and a short prompt, and you'd
rather keep it in one file than spread it across a layout. Parsing the log and
grouping the commits are plain functions, and only the writer talks to a
model. It sits at the other end from the layered layout in
[the blueprint](../../docs/blueprint.md), which earns its keep once the roles
multiply or a prompt needs its own review.

[release-notes-direct](../release-notes-direct/) is the same agent written as
one ordinary function body, so the two side by side show the chain style and
the direct style.

## What You Need

Nothing but pnpm and Node 24 or newer. The engine is a stub that gives back the
same notes for any prompt, so there is no key and no network. To go live,
call `build_flow` with an engine from `create_engine({...})` and a real model
name, and run what it returns.

## Flow

```text
chain         a git log in, release-notes markdown out
├─ commits    split each line into a hash and a subject
├─ grouped    bucket the subjects by conventional-commit type
├─ notes      call the writer with the groups, through ctx.call
│  └─ writer  model_step: a headline and highlights, held to notes_schema
└─ output     render the markdown, with a count for each type
```

## How to Run

```bash
pnpm exec tsx examples/release-notes/main.ts
```

## What You'll See

The release notes for a five-commit sample log, as markdown: the stub's
headline, its three highlights, and a count of the commits by type.

## Read Next

- [docs/blueprint.md](../../docs/blueprint.md#pick-the-right-tier-first) says when one file is enough and when to grow into the layout.
- [docs/composition.md](../../docs/composition.md#two-ways-to-write-a-flow) compares the chain style with the direct style.
- [Lesson 4, The Spine](../../docs/learn/04-the-spine.md) teaches `chain` step by step.
