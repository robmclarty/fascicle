# hello-claude-cli-lisp

The [hello-claude-cli](../hello-claude-cli/) program written again in a style
close to Lisp (a family of languages built from nested expressions). It does
exactly what the plain version does, with the same engine, the same flow, and
the same output. Only the shape of the code is different.

![Terminal output of the hello-claude-cli-lisp example](./screenshot.png)

## What It Teaches

Use this when you want to see how far TypeScript bends toward expressions, or
you think in Scheme and want to know how a flow reads in that style. Read it
next to the plain version.

TypeScript is an expression language hiding inside a statement language, and
if you lean on that, the code maps almost line for line onto Scheme (a Lisp
dialect). The flow is built inline as nested calls with no intermediate names,
a ternary stands in for `if`, a function that's called on the spot stands in
for `let`, and the comma operator stands in for `begin`. Each of these is
annotated in [main.ts](./main.ts), and the header comment holds the whole
program in Scheme to read alongside it.

## What You Need

The same as [hello-claude-cli](../hello-claude-cli/): a Claude subscription,
with the `claude` command on your PATH and `claude auth login` already run. No
API key is needed.

## Flow

```text
sequence    ask claude once, then keep the reply text
├─ step     one claude_cli call, model and system from defaults
└─ extract  keep the reply text, or its JSON when not a string
```

The code differs only in shape, so the flow draws the same tree as the plain
version.

## How to Run

```bash
pnpm exec tsx examples/hello-claude-cli-lisp/main.ts
pnpm exec tsx examples/hello-claude-cli-lisp/main.ts "your prompt here"
```

## What You'll See

The same two lines as the plain version: the prompt, and the model's
one-sentence reply.

## Read Next

- [Lesson 9, Many Ways to Think](../../docs/learn/09-many-ways-to-think.md)
  writes one solver in five styles and shows that every one of them becomes
  the same steps.
- [docs/composition.md](../../docs/composition.md#two-ways-to-write-a-flow)
  covers the declarative and direct ways to write a flow, which you can mix in
  any style.
- [hello-claude-cli](../hello-claude-cli/) is the plain version.
