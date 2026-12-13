# researcher

A research agent that searches, reads what it finds, and writes a brief that
cites its sources. The caller hands it the `search` and `fetch` functions, so
the agent's only side effects sit at that boundary, and here both are mocks
over two in-memory pages. The [researcher](../agents/researcher/) agent itself
is demo code in [`../agents/`](../agents/), so copy it next to this example
when you port it into your own project.

![Terminal output of the researcher example](./screenshot.png)

## What It Teaches

Use this when you want an agent that does research in rounds and you plan to
plug in your own search and fetch (a search API, a server you run, your own
index). Each round searches, fetches the top hits it hasn't seen yet, and asks
the model to fold them into the running notes. The model's reply also says
whether it has enough, and the loop stops on that, when a search turns up
nothing new, or at the round cap for the depth you asked for (1, 3, or 5
rounds for `shallow`, `standard`, or `deep`).

To go live, swap `make_stub_engine` for `create_engine({...})` and pass a real
`search` and `fetch`. `fascicle/web` has both pieces: a `search` can call an
adapter such as `brave_search({ api_key })` with the query, and a `fetch` can
call the `execute` of the `web_fetch` tool with the URL.

## What You Need

Nothing but pnpm and Node 24 or newer. The stub engine answers with one canned
summary, so there is no key and no network.

## Flow

The dispatcher builds the round loop when it runs, from the `depth` in the
input, so the loop draws as a second tree.

```text
researcher                compose: a cited brief from the caller's search and fetch
└─ researcher_dispatcher  size the loop for the depth, then call it

loop                         one round here, since the depth is shallow
├─ researcher_round          search, then fetch the top two new hits
│  └─ researcher_summarizer  the model call: notes, brief, sources, next query
└─ guard  researcher_guard   stop on has_enough, or when no new hits turn up
```

## How to Run

```bash
pnpm exec tsx examples/researcher/main.ts
```

## What You'll See

The brief, the two sources it cites (each with its URL, title, and a quote),
and the notes the summarizer kept.

## Read Next

- [docs/web.md](../../docs/web.md) covers `web_search` and `web_fetch`, the real tools for both roles.
- [web-research](../web-research/) takes the other route and hands the web tools to the model itself.
- [Lesson 11, Build a Real Tool](../../docs/learn/11-build-a-real-tool.md) teaches `loop`, with a guard and a round cap, step by step.
- [Lesson 14, Give the Model Hands](../../docs/learn/14-give-the-model-hands.md#tools-you-dont-have-to-write) introduces the web tools.
