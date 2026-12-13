# agents

**What it teaches:** how an agent is built from a markdown prompt and a zod schema (a TypeScript-friendly description of a data shape). `define_agent` joins the two into a function you can call.

**Use this when** you want to read the reference agents that other examples import, or you plan to copy one into your own app.

This folder has no run command of its own. Run one of the examples that use these agents, such as [reviewer](../reviewer/), [documenter](../documenter/), or [researcher](../researcher/).

The prompt carries the role and the output contract in its frontmatter (the header block at the top of the file). The schema types the result, and the factory turns both into a callable agent. These agents are demo code, not part of the published package. The examples that use them import them with relative paths, so copy this folder next to whichever example you port into your own project.

## What You Need

Nothing to run this folder. Each example says what it needs.

## The Agents

| Agent | What it does |
| --- | --- |
| [reviewer/](./reviewer/) | reviews a unified diff and returns a summary plus severity-tagged findings |
| [documenter/](./documenter/) | documents a file or symbol target in a requested style |
| [researcher/](./researcher/) | iterates over injected `search` and `fetch` functions and writes a cited brief |

## Flow

The researcher's dispatcher builds its round loop at run time from `depth`, so that loop draws as the last tree.

```text
reviewer  one model call: a diff in, a schema-checked review out

documenter  one model call: a file or symbol in, a schema-checked doc out

researcher                compose: a cited brief from injected search and fetch
└─ researcher_dispatcher  build the round loop for the depth, then call it

loop                         1, 3, or 5 rounds for shallow, standard, or deep
├─ researcher_round          injected search, then fetch the top 2 to 4 new hits
│  └─ researcher_summarizer  the model call: notes, brief, sources, next query
└─ guard  researcher_guard   stop on has_enough or when no new hits turn up
```

## Read Next

- [Writing a harness](../../docs/writing-a-harness.md): where agents fit in a program.
- [Lesson 13: Grow into the Blueprint](../../docs/learn/13-grow-into-the-blueprint.md).
