# hello

**What it teaches:** how three plain steps join into a flow, and how one `run` call executes that flow.

**Use this when** you are new to Fascicle and want to see a flow run before you add a model.

![Terminal output of the hello example](./screenshot.png)

This is the smallest working harness. (A harness is the program around a model that runs the steps for it.) It has a flow, which is a value that holds the steps, one `run` call, and a short program around both.

## What You Need

Nothing. It runs offline, with no network and no API keys.

## Flow

```text
sequence          three pure steps, no engine and no model call
├─ parse          split the input sentence on whitespace
├─ reverse_words  reverse the order of the words
└─ join           join the words back into one sentence
```

## Run

```bash
pnpm exec tsx examples/hello/main.ts
pnpm exec tsx examples/hello/main.ts "your custom input here"
```

## Read Next

- [Concepts](../../docs/concepts.md): what a step, a flow, and a run are.
- [Lesson 1: A Step Is a Function with a Name](../../docs/learn/01-a-step.md).
