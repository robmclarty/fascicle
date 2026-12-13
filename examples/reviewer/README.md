# reviewer

A code reviewer that reads a diff and gives back typed findings, each with a
severity, a category, and a message, plus a one-paragraph summary. The agent
is a markdown prompt and a zod schema joined by `define_agent`, and the
[reviewer](../agents/reviewer/) definition is demo code in
[`../agents/`](../agents/), so copy it next to this example when you port it
into your own project.

![Terminal output of the reviewer example](./screenshot.png)

## What It Teaches

Use this when you want a first pass of review on a diff before a person reads
it, or when you want to see how small an agent can be. The prompt lives in
`prompt.md`, where the frontmatter names the agent and the body sets the role
and the output rules. The schema says what a finding holds (a severity of
`info`, `minor`, `major`, or `blocker`, a category, a message, and an optional
file, line, and suggestion). `define_agent` turns the two into a step that
takes `{ diff, focus }` and returns a review that has already been checked
against that schema.

## What You Need

Nothing but pnpm and Node 24 or newer. The engine is a stub that answers any
prompt with one canned review, so there is no key and no network. To go live,
swap `make_stub_engine` for `create_engine({...})` from `fascicle`.

## Flow

The flow is the one `reviewer` step, so this tree draws the program that
drives it.

```text
run_reviewer         review a sample payments diff
├─ make_stub_engine  answer any prompt with one canned review
└─ reviewer          the model call, focused on correctness and tests
   ├─ md_path        prompt.md, sent as the system prompt
   ├─ build_prompt   the focus areas, then the diff, as the user message
   └─ schema         check the reply against reviewer_output_schema
```

## How to Run

```bash
pnpm exec tsx examples/reviewer/main.ts
```

## What You'll See

The summary, then two findings: a `major` correctness finding at
`src/payments.ts:12` with a suggested fix, and a `minor` note that no test
covers the new branch.

## Read Next

- [docs/api-reference.md](../../docs/api-reference.md#define_agent-markdown-driven-agents) covers `define_agent` and the prompt file's frontmatter.
- [agents](../agents/) lists the reference agents and how each one is built.
- [Lesson 5, The Model Is Just Another Step](../../docs/learn/05-the-model-is-a-step.md) teaches the schema and the stand-in engine step by step.
