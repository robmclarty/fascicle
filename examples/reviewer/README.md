# reviewer

**What it teaches:** how an agent turns a diff into typed findings, each with a severity tag, and checks the result against a schema.

**Use this when** you want a first-pass automated code review, or you want a short example of a markdown-defined agent.

![Terminal output of the reviewer example](./screenshot.png)

The example wires the markdown-defined [reviewer](../agents/reviewer/) agent to a small in-process engine. That engine returns canned output that matches the schema, so there is no key and no network. It shows how an agent factory plugs into the rest of Fascicle and returns structured findings.

To drive the same flow against a real provider, swap `make_stub_engine` for `create_engine({...})` from `fascicle`. The agent definition is demo code in [`../agents/`](../agents/). Copy it next to this example when you port it into your own project.

## What You Need

Nothing. The engine is a stub.

## Flow

The flow is the single `reviewer` step, so this tree draws the program that drives it.

```text
run_reviewer         review the sample payments diff, no keys or network
├─ make_stub_engine  answer any prompt with one canned review
└─ reviewer          the model call, focused on correctness and tests
   ├─ md_path        prompt.md, sent as the system prompt
   ├─ build_prompt   the focus areas, then the diff, as the user message
   └─ schema         check the reply against reviewer_output_schema
```

## Run

```bash
pnpm exec tsx examples/reviewer/main.ts
```

## Read Next

- [Lesson 5: The Model Is Just Another Step](../../docs/learn/05-the-model-is-a-step.md).
- [Blueprint](../../docs/blueprint.md): how agents fit in a larger app.
