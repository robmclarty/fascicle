# release-notes

**What it teaches:** how a whole agent fits in one file. It has one model role, and the flow reads top to bottom as a single `chain`.

**Use this when** an agent has one model role and a short prompt. Start here, and reach for the layered layout in [the blueprint](../../docs/blueprint.md) only when roles multiply or the prompt needs its own review.

![Terminal output of the release-notes example](./screenshot.png)

The system prompt is an inline string, the schema sits beside it, and the whole topology is one `chain`.

## What You Need

Nothing. The engine is a canned stub, so the example runs with no keys and no network. To go live, swap `make_stub_engine()` for `create_engine({...})`.

## Flow

```text
chain
├─ commits    hash and subject per raw git log --oneline line, pure
├─ grouped    bucket subjects by conventional-commit type, pure
├─ notes      call the writer through ctx.call on every release
│  └─ writer  model_step to the notes schema, the only model boundary
└─ output     step
```

The `output` row renders the release-notes markdown, and it is pure too.

## Run

```bash
pnpm exec tsx examples/release-notes/main.ts
```

## Read Next

- [Blueprint](../../docs/blueprint.md): the layered layout for larger apps.
- [Lesson 4: The Spine](../../docs/learn/04-the-spine.md).
