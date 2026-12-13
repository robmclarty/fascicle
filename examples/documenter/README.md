# documenter

**What it teaches:** how a markdown-defined agent writes a doc comment for one function, in a style you choose, and checks the result against a schema.

**Use this when** you want generated doc comments, or you want a short, working example of the agent pattern.

![Terminal output of the documenter example](./screenshot.png)

The `documenter` agent accepts either a file or a symbol (a named function or value) as its target, and it passes the requested style through to the prompt. This example documents the `sum` function. The engine is a stub that returns one canned, schema-valid doc, so there is no key and no network. To run against a real provider, swap `make_stub_engine` for `create_engine({...})`.

The agent definition is demo code in [`../agents/`](../agents/). Copy it next to this example when you port it into your own project.

## What You Need

Nothing. The engine is a stub.

## Flow

The flow is the single `documenter` step, so this tree draws the program that drives it.

```text
run_documenter       document the sum function as tsdoc, no keys or network
├─ make_stub_engine  answer any prompt with one canned doc
└─ documenter        the model call on the symbol's signature and body
   ├─ md_path        prompt.md, sent as the system prompt
   ├─ build_prompt   the style, then the symbol, as the user message
   └─ schema         check the reply against documenter_output_schema
```

## Run

```bash
pnpm exec tsx examples/documenter/main.ts
```

## Read Next

- [Writing a harness](../../docs/writing-a-harness.md): where an agent like this one fits.
- [Lesson 11: Build a Real Tool](../../docs/learn/11-build-a-real-tool.md).
