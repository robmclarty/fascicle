# release-notes-direct

The [release-notes](../release-notes/) agent again, written as one ordinary
TypeScript function instead of a `chain`. It turns a git log into release
notes, and it calls the model only when the release has something in it that
users would notice.

![Terminal output of the release-notes-direct example](./screenshot.png)

## What It Teaches

Fascicle has two ways to write a flow. release-notes declares its stages as a
`chain`. This version is one named `step` whose body is plain code: `const`
bindings, an `if`, an early return, and `ctx.call(writer, ...)` where the
model comes in. `ctx.call` runs the writer as a child of the step, so its span
still nests under `release_notes` in the trajectory, and an abort or an error
travels the same way it would in a chain.

The `if` is the reason for the second style. A release with no `feat` and no
`fix` commits gets a maintenance note, and the model is never called. A chain
has a hard time saying "this stage runs only for some inputs", and a function
body says it in one line. When the stages are the same for every input,
prefer the chain. When the input decides what runs, write the body.

The parsing, the grouping, the schema, and the stub engine all come from the
sibling example, so this file holds only what differs between the two styles.

Use this when the control flow depends on the data, such as skipping a model
call for some inputs, and a fixed chain would hide that decision.

## What You Need

Nothing but pnpm and Node 24 or newer. The engine is a stub that returns a
canned headline and highlights, so there is no key, no network, and no model.

## Flow

The step declares the writer with `{ arm: writer }`, so `describe` draws it
under the step. A run's trajectory nests the writer call the same way, inside
the step that called it.

```text
release_notes  parse, group, and render in one ordinary TypeScript body
└─ writer      the one model call, skipped for a maintenance release
```

## How to Run

```bash
pnpm exec tsx examples/release-notes-direct/main.ts
```

## What You'll See

Two sets of notes. The first comes from a log with a `feat` and a `fix`, so it
went through the writer and has a headline and two highlights. The second
comes from a log of chores and docs, so it's a maintenance note that no model
call produced. Both end with a count of the commits by type.

## Read Next

- [docs/composition.md](../../docs/composition.md#two-ways-to-write-a-flow)
  compares the chain style with the direct style.
- [release-notes](../release-notes/) is the same agent written as a `chain`.
- [Lesson 9, Many Ways to Think](../../docs/learn/09-many-ways-to-think.md)
  writes one solver in five styles, the direct style among them.
