# documenter

The [documenter](../agents/documenter/) agent writing a doc comment for one
function. It takes the `sum` function's name, signature, and body, asks for
`tsdoc`, and gets back the comment block plus a sentence on what the function
is for, both checked against a schema.

![Terminal output of the documenter example](./screenshot.png)

## What It Teaches

Use this when you want generated doc comments, or the smallest working example
of an agent that's a markdown prompt and a schema.

The agent takes either a whole file or one symbol (a named function or value)
as its target, and a style of `tsdoc`, `jsdoc`, or `markdown`, which defaults
to `tsdoc`. Its prompt lives in `prompt.md` and is sent as the system prompt.
Its `build_prompt` puts the style first and then the target in the user
message. The reply has to match `documenter_output_schema`, which has two
fields, `doc` and `inferred_purpose`.

The engine is `make_stub_engine` from `fascicle/testing`, set to answer every
call with one canned, schema-valid doc, so there is no key and no network. To
run against a real provider, swap it for `create_engine({...})`.

The agent is demo code in [`../agents/`](../agents/). Copy it next to this
example when you port it into your own project.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## Flow

The flow is the single `documenter` step, so this tree draws the program that
drives it.

```text
run_documenter       document the sum function as tsdoc, no keys or network
├─ make_stub_engine  answer any prompt with one canned doc
└─ documenter        the model call on the symbol's signature and body
   ├─ md_path        prompt.md, sent as the system prompt
   ├─ build_prompt   the style, then the symbol, as the user message
   └─ schema         check the reply against documenter_output_schema
```

## How to Run

```bash
pnpm exec tsx examples/documenter/main.ts
```

## What You'll See

The inferred purpose on one line, then the doc comment for `sum` as it would
sit above the function.

## Read Next

- [docs/blueprint.md](../../docs/blueprint.md#prompts-markdown-not-string-literals)
  explains why prompts live in markdown files and when `define_agent` is
  enough.
- [docs/testing.md](../../docs/testing.md#make_stub_engine) covers
  `make_stub_engine`, and the caveat that follows it is about agents like this
  one.
- [Lesson 13, Grow into the Blueprint](../../docs/learn/13-grow-into-the-blueprint.md#prompts-become-files)
  moves a flow's prompts into markdown files, one step at a time.
