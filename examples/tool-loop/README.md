# tool-loop

**What it teaches:** how the engine runs a loop in which the model asks for a tool, the tool runs, and the model reads the result and answers.

**Use this when** the model needs a fact or an action from outside, such as a weather lookup, a database read, or a calculator.

![Terminal output of the tool-loop example](./screenshot.png)

The example registers one tool, `get_weather`, which reads the temperature from wttr.in. The engine runs the loop: the model asks for the tool, the engine calls the `execute` function, the result goes back to the model, and the model writes its final answer.

It uses the `openrouter` provider so that the `execute` function actually runs. Under the `claude_cli` provider, tools marked `tool_bridge: 'allowlist_only'` are dropped in favor of the CLI's own built-in tools, which is a different pattern.

## What You Need

An OpenRouter API key, exported as `OPENROUTER_API_KEY` or set in the root `.env` (see `.env.example`). The model is `openai/gpt-4o-mini`. The example also needs network access to wttr.in.

## Flow

```text
engine             openrouter, openai/gpt-4o-mini by default
└─ model_step      the one call, with the tool loop inside it
   ├─ turn 1       the model asks for get_weather with a city
   ├─ get_weather  execute fetches the temperature from wttr.in
   ├─ turn 2       the model reads the result and answers
   └─ output       the final text once a turn calls no tool, 4 turns max
```

The flow itself is one `model_step`, and the tool loop runs inside that one model boundary.

## Run

```bash
pnpm exec tsx --env-file=.env examples/tool-loop/main.ts
pnpm exec tsx --env-file=.env examples/tool-loop/main.ts "What is the temperature in Oslo?"
```

## Read Next

- [Lesson 14: Give the Model Hands](../../docs/learn/14-give-the-model-hands.md).
- [Providers](../../docs/providers.md): how each provider handles tools.
