# structured-output

**What it teaches:** how to make a model's reply match a zod schema (a TypeScript-friendly description of a data shape), and how the engine retries when the reply does not match.

**Use this when** your code needs typed data from a model, such as a plan, a list, or a record, instead of free text.

![Terminal output of the structured-output example](./screenshot.png)

The engine checks the reply against `plan_schema`. If the first reply does not parse, the engine sends the zod issues back and tries again, up to `schema_repair_attempts` times. If every try fails, it throws `schema_validation_error`. The caller catches that error to show both the raw text and the list of issues.

## What You Need

An OpenRouter API key, exported as `OPENROUTER_API_KEY` or set in the root `.env` (see `.env.example`). The model is `openai/gpt-4o-mini`.

## Flow

```text
engine          openrouter, openai/gpt-4o-mini by default
└─ model_step   one call whose reply must match plan_schema
   ├─ reply     the model answers the brief with JSON
   ├─ validate  parse the reply as { title, steps, risk }
   ├─ repair    send the zod issues back and parse again, 2 at most
   └─ result    the parsed plan, else schema_validation_error
```

The flow itself is one `model_step`, and the repair rounds run inside it.

## Run

```bash
pnpm exec tsx --env-file=.env examples/structured-output/main.ts
pnpm exec tsx --env-file=.env examples/structured-output/main.ts "migrate the payments service to pg17"
```

## Read Next

- [Providers](../../docs/providers.md): the OpenRouter provider and its keys.
- [API reference](../../docs/api-reference.md): `model_step` and the schema options.
