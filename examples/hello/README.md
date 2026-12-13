# hello

The smallest program that Fascicle can run. Three plain steps join into a
flow, one `run` call executes it, and a few lines around both print what went
in and what came out.

![Terminal output of the hello example](./screenshot.png)

## What It Teaches

A flow is a value. `sequence([parse, reverse_words, join])` doesn't run
anything when it's built. It only says which steps go in which order, and
`run(flow, input)` is the one place where they actually run. Each step hands
its output to the next, so the sentence comes back with its words reversed.

Use this when you're new to Fascicle and want to see a flow run before you
add a model to it. Nothing here calls one, so the only thing to watch is the
composition.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

```text
sequence          three plain steps, no engine and no model call
├─ parse          split the sentence on whitespace
├─ reverse_words  reverse the order of the words
└─ join           join the words back into one sentence
```

## How to Run

```bash
pnpm exec tsx examples/hello/main.ts
pnpm exec tsx examples/hello/main.ts "your custom input here"
```

With no argument it reverses `hello world from agent kit`. Any words that you
pass are joined into one sentence and used instead.

## What You'll See

Two lines, `input:` and `output:`, with the same words in opposite order.

## Read Next

- [docs/getting-started.md](../../docs/getting-started.md) installs Fascicle
  and builds a first flow of your own.
- [docs/concepts.md](../../docs/concepts.md) explains what a step, a flow, and
  a run are.
- [Lesson 1, A Step Is a Function with a Name](../../docs/learn/01-a-step.md)
  starts the course, and lesson 2 builds a `sequence` like this one.
