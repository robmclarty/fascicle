# researcher

**What it teaches:** how an agent can search, read sources, and write a cited brief, when the caller passes in the search and fetch functions.

**Use this when** you want a research agent, and you plan to swap its search and fetch for real services.

![Terminal output of the researcher example](./screenshot.png)

This example wires the [researcher](../agents/researcher/) agent to a stub engine and to mock `search` and `fetch` functions. The stub engine returns one canned summary, and the mocks return a small in-memory set of documents. So the example shows the whole loop without any network or key.

To drive it against real services, replace `make_stub_engine` with `create_engine({...})`, and supply real `search` and `fetch` functions. The [web-research](../web-research/) example shows how the tools in `fascicle/web` fill both roles, and [the web tools doc](../../docs/web.md) covers them in full. The agent definition is demo code in [`../agents/`](../agents/). Copy it next to this example when you port it into your own project.

## What You Need

Nothing for this example. Real search needs a backend, such as a search key or a server you run yourself. The web tools doc covers the setup.

## Flow

The dispatcher builds its round loop at run time from `depth`, so the loop draws as a second tree.

```text
researcher                compose: a cited brief from injected search and fetch
└─ researcher_dispatcher  size the loop for shallow depth, then call it

loop                         one round at shallow depth
├─ researcher_round          mock search, then fetch both hits from the corpus
│  └─ researcher_summarizer  the model call; a canned, schema-checked summary
└─ guard  researcher_guard   stop on has_enough or when no new hits turn up
```

## Run

```bash
pnpm exec tsx examples/researcher/main.ts
```

## Read Next

- [Web tools](../../docs/web.md): `fascicle/web`, the real search and fetch tools.
- [Lesson 14: Give the Model Hands](../../docs/learn/14-give-the-model-hands.md).
