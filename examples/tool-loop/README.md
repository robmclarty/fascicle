# tool-loop

A model that looks something up before it answers. The example gives one
`model_step` a single tool, `get_weather`, which reads the current temperature
for a city from wttr.in, and the engine runs the loop: the model asks for the
tool, the engine runs it, the result goes back to the model, and the model
writes its answer.

![Terminal output of the tool-loop example](./screenshot.png)

## What It Teaches

Use this when the model needs a fact or an action that lives outside it (a
weather lookup, a database read, a calculator). `define_tool` takes a name, a
description, a zod `input_schema`, and an `execute` function. The engine
checks the model's arguments against the schema before `execute` runs, so
`execute` gets a typed `{ city }` and has nothing left to parse. It also
passes `ctx.abort` along, so a cancelled run cancels the fetch too.

The whole loop runs inside the one `model_step`, so its output is the model's
final text. `max_steps: 4` caps the model's turns, and a run that hits the cap
ends there instead of going round forever. Reach for `model_call` when you
also want the envelope (which tools ran, the usage, the finish reason).

The example uses the `openrouter` provider, and every provider but one runs
`execute` the same way, in your own process. `claude_cli` is the exception,
because the CLI brings its own tools and, under its default
`tool_bridge: 'allowlist_only'`, drops any tool that has an `execute`
([cli.md](../../docs/cli.md#tool-bridging) has the details).

## What You Need

An OpenRouter key, exported as `OPENROUTER_API_KEY` or set in the root `.env`
(see `.env.example`), and network access to wttr.in. The model is
`openai/gpt-4o-mini`, and a run is usually two model turns.

## Flow

The flow itself is one `model_step`, and the tool loop runs inside it.

```text
engine             openrouter, openai/gpt-4o-mini by default
└─ model_step      the one call, with the tool loop inside it
   ├─ turn 1       the model asks for get_weather with a city
   ├─ get_weather  execute fetches the temperature from wttr.in
   ├─ turn 2       the model reads the result and answers
   └─ output       the final text, once a turn asks for no tool (4 turns at most)
```

## How to Run

```bash
pnpm exec tsx --env-file=.env examples/tool-loop/main.ts
pnpm exec tsx --env-file=.env examples/tool-loop/main.ts "What is the temperature in Oslo?"
```

The first command asks about Vancouver. The second asks whatever you pass.

## What You'll See

The question and a one-sentence answer that carries the temperature the tool
read, in Celsius.

## Read Next

- [docs/cookbook.md](../../docs/cookbook.md#tool-loops) covers tool loops, with approval and tools that end the turn.
- [Lesson 14, Give the Model Hands](../../docs/learn/14-give-the-model-hands.md) teaches tools step by step.
