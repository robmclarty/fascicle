# structured-output

Ask a model for a plan and get back a typed object, not a paragraph. One
`model_step` holds the reply to a zod schema (`{ title, steps, risk }`), and
the engine repairs a reply that doesn't fit before it gives up.

![Terminal output of the structured-output example](./screenshot.png)

## What It Teaches

Use this when the next thing in your program is code rather than a person (a
plan to execute, a list to loop over, a record to save), so you need data with
a known shape. The engine shows the model the schema, parses the reply, and
checks it. When the reply doesn't fit, it sends the zod issues back to the
model and asks again, up to `schema_repair_attempts` times (2 here, and 1 when
you don't set it). If every try fails, it throws `schema_validation_error`,
and the example catches that and prints the raw text beside the list of
issues, which is what you need to see why the model missed.

Because this is `model_step`, the step's output is the parsed plan itself.
Reach for `model_call` when you also want the usage and the cost.

## What You Need

An OpenRouter key, exported as `OPENROUTER_API_KEY` or set in the root `.env`
(see `.env.example`). The model is `openai/gpt-4o-mini`, and one run is a call
or two, which costs a fraction of a cent.

## Flow

The flow itself is one `model_step`, and the repair rounds run inside it.

```text
engine          openrouter, openai/gpt-4o-mini by default
└─ model_step   one call whose reply has to match plan_schema
   ├─ reply     the model answers the brief with JSON
   ├─ validate  parse the reply as { title, steps, risk }
   ├─ repair    send the zod issues back and parse again, twice at most
   └─ result    the parsed plan, or schema_validation_error
```

## How to Run

```bash
pnpm exec tsx --env-file=.env examples/structured-output/main.ts
pnpm exec tsx --env-file=.env examples/structured-output/main.ts "migrate the payments service to pg17"
```

The first command plans the default brief, which is to cut a minimal release
candidate for the billing service. The second plans whatever you pass.

## What You'll See

The brief, then the plan as JSON: a title, a list of steps, and a `risk` of
`low`, `med`, or `high`. The model writes the plan, so the words change from
run to run while the shape stays the same.

## Read Next

- [docs/cookbook.md](../../docs/cookbook.md#structured-output-with-zod) shows the same pattern in a few lines.
- [docs/troubleshooting.md](../../docs/troubleshooting.md#schema_validation_error) says what to try when the repairs run out.
- [Lesson 5, The Model Is Just Another Step](../../docs/learn/05-the-model-is-a-step.md#break-the-contract) breaks a schema on purpose and reads the error.
