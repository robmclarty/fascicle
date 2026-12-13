# agents

The three reference agents that other examples import. Two of them are a
markdown prompt and a zod schema joined by `define_agent` from
`fascicle/agents`, and the third is a loop with an agent like them inside. This
folder has nothing to run on its own. Run [reviewer](../reviewer/),
[documenter](../documenter/), or [researcher](../researcher/) to see an agent
work.

## What It Teaches

Use this when you want to see how an agent is put together before you write
one, or when you're about to copy one of these into your own app.

Each agent sits in a folder of its own. The prompt is a markdown file whose
frontmatter (the block between the `---` lines at the top) gives the agent its
name and description, and whose body is the system prompt. The schema in
`schema.ts` is the shape the reply has to match. The factory in `agent.ts`
passes both to `define_agent`, along with a `build_prompt` that turns the
agent's input into the user message, and gets back a step you can run or drop
into a flow. Each folder also has tests under `__tests__/` that drive the
agent against a stub engine.

These agents are demo code, not part of the published package. The examples
import them by relative path, so copy this folder next to whichever example you
port into your own project.

## What You Need

Nothing to read the code. Each example that runs an agent says what it needs.

## The Agents

| Agent | What it does |
| --- | --- |
| [reviewer/](./reviewer/) | reviews a unified diff and returns a summary plus findings tagged by severity |
| [documenter/](./documenter/) | writes a doc comment for a file or one symbol, in `tsdoc`, `jsdoc`, or `markdown` style |
| [researcher/](./researcher/) | searches and fetches through functions that you pass in, round after round, and writes a brief that cites its sources |

The reviewer is used by [reviewer](../reviewer/),
[bench-reviewer](../bench-reviewer/), and
[learn-reviewer](../learn-reviewer/).

## Flow

The reviewer and the documenter are one model call each. The researcher picks
its round loop at run time from the `depth` it's asked for, so that loop draws
as a tree of its own.

```text
reviewer  one model call: a diff in, a schema-checked review out

documenter  one model call: a file or symbol in, a schema-checked doc out

researcher                compose: a cited brief from the search and fetch you pass in
└─ researcher_dispatcher  build the round loop for the depth, then call it

loop                         1, 3, or 5 rounds for shallow, standard, or deep
├─ researcher_round          search, then fetch the top 2 to 4 new hits
│  └─ researcher_summarizer  the model call: notes, brief, sources, next query
└─ guard  researcher_guard   stop on has_enough or when no new hits turn up
```

## Read Next

- [docs/blueprint.md](../../docs/blueprint.md#prompts-markdown-not-string-literals)
  explains why prompts live in markdown files and when `define_agent` is
  enough.
- [docs/testing.md](../../docs/testing.md#the-define_agent-caveat) covers what
  to watch for when you test an agent like these against a stub engine.
- [Lesson 13, Grow into the Blueprint](../../docs/learn/13-grow-into-the-blueprint.md#prompts-become-files)
  moves a flow's prompts into markdown files, one step at a time.
