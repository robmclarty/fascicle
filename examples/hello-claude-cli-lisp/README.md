# hello-claude-cli-lisp

**What it teaches:** that one harness can be written in two styles, and that TypeScript can be written in a style close to Lisp (a family of languages built from nested lists).

**Use this when** you want to compare styles, or you want to see how a TypeScript program maps onto a Lisp-style program. Read it next to [hello-claude-cli](../hello-claude-cli/), which does the same job in the usual style.

![Terminal output of the hello-claude-cli-lisp example](./screenshot.png)

The code does the same thing as the plain version. The point is teaching: TypeScript is an expression language hiding inside a statement language. If you lean on that, you can write code that maps almost line for line onto Scheme (a Lisp dialect). Each technique in [main.ts](./main.ts) is annotated, and the header comment holds a Scheme version of the whole program to read alongside it.

## What You Need

The same as [hello-claude-cli](../hello-claude-cli/): a Claude subscription, with the `claude` command on your PATH and `claude auth login` already run. No API key is needed.

## Flow

```text
sequence    ask claude once, then keep the reply text
├─ step     one claude_cli call, model and system from defaults
└─ extract  keep the reply text, or its JSON when not a string
```

The code differs only in shape, so the flow draws the same tree as the plain version.

## Run

```bash
pnpm exec tsx examples/hello-claude-cli-lisp/main.ts
pnpm exec tsx examples/hello-claude-cli-lisp/main.ts "your prompt here"
```

## Read Next

- [Composition](../../docs/composition.md#two-ways-to-write-a-flow): the two ways to write a flow.
- [Lesson 2: Steps in a Row](../../docs/learn/02-steps-in-a-row.md).
