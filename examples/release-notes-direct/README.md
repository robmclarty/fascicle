# release-notes-direct

**What it teaches:** how to write the same agent as one ordinary TypeScript function, where the model call happens only when the input needs one.

**Use this when** the control flow depends on the data, such as skipping the model for some inputs, and a fixed chain cannot say that clearly.

![Terminal output of the release-notes-direct example](./screenshot.png)

This is the same agent as [release-notes](../release-notes/), written in the direct style. Where release-notes declares its topology as a `chain`, this version is one named `step` whose body is plain TypeScript: `const` bindings, an `if`, an early return, and `ctx.call(writer, ...)` at the model boundary. `ctx.call` keeps spans, abort, and error paths intact, so the trajectory still shows the writer call nested under the step. The helpers (parsing, grouping, the schema, and the stub engine) come from the sibling file, so this file shows only what differs between the two styles.

The model call here is conditional. A release with no user-facing commits (no `feat` and no `fix`) gets a maintenance note with no model call at all. A fixed composition cannot say "this stage runs only for some inputs" this plainly, but a plain function body can. When the topology is fixed, prefer the chain. When the control flow depends on the data, write the body.

## What You Need

Nothing. The engine is a canned stub.

## Flow

```text
release_notes  parse, group, and render in one ordinary TypeScript body
└─ writer      the only model boundary, skipped for maintenance releases
```

## Run

```bash
pnpm exec tsx examples/release-notes-direct/main.ts
```

## Read Next

- [Composition](../../docs/composition.md#two-ways-to-write-a-flow): the chain style and the direct style.
- [Lesson 4: The Spine](../../docs/learn/04-the-spine.md).
