# otel-grafana

An agent's traces and metrics, sent to OpenTelemetry and charted on a Grafana
dashboard. A small trip-planner agent answers twenty questions, and every model
turn, tool call, token, and retry shows up in Grafana.

![The bundled Grafana dashboard](./screenshot.png)

## What It Teaches

Everything that Fascicle knows about a run travels on one trajectory stream.
`create_otel_trajectory_logger` from `fascicle/otel` turns that stream into
OpenTelemetry spans, and with `metrics: true` it also records the standard
GenAI metrics: token usage, model turn time, tool time, estimated cost, and the
retries that the engine absorbed. You register the OpenTelemetry SDK once at
startup, create one logger, and pass it to every `run` as `trajectory`. Any
backend that speaks OpenTelemetry can chart the results, and this example sends
them to Grafana's all-in-one image.

The model is a pretend provider inside the process. Every run takes two turns,
one that calls the `fetch_forecast` tool and one that answers. The provider
adds made-up latency and token counts, reports a prompt cache the way a real
one behaves (the first turn writes the system prompt and the tool's schema,
later turns read them back, and every tenth turn finds the entry expired), and
every ninth turn fails like a real rate limit so the engine has something to
retry. No key is needed, and a real
provider would chart the same way, because the logger watches the run rather
than the provider.

Use this when you want dashboards for what your agents spend and how long they
take, such as tokens, turn time, cost, and retries.

## What You Need

Docker, to run the `grafana/otel-lgtm` image, and the OpenTelemetry SDK
packages, which come with the repo's dev dependencies. No key.

The program looks for a collector at `OTEL_EXPORTER_OTLP_ENDPOINT` (default
`http://localhost:4318`) before it starts, and stops with a hint if nothing
answers.

## Flow

```text
chain          one question in, one piece of advice out
├─ advice      ask the planner through ctx.call
│  └─ planner  the model call, with a span per turn and the tool call as an event
└─ output      return the advice
```

## How to Run

Start the Grafana OpenTelemetry stack in one terminal:

```bash
docker run --rm -p 3000:3000 -p 4318:4318 grafana/otel-lgtm
```

Then run the example in another:

```bash
pnpm exec tsx examples/otel-grafana/main.ts
```

Open <http://localhost:3000> and import [dashboard.json](./dashboard.json)
(Dashboards, then New, then Import). [docs/grafana.md](../../docs/grafana.md)
walks through every step.

## What You'll See

In the terminal, a progress line every five runs, then where the data went. In
Grafana, the dashboard: the model turns, the tokens and estimated cost they
added up to, the retries the engine absorbed, and charts of tokens, turn time,
tool time, cost, and prompt-cache reads and writes over time. One run of the
example gives 40 model turns. The screenshot above shows what a long-lived
agent looks like, from one process that called `run_otel_grafana` fourteen
times over fifteen minutes.

The traces land next to the metrics. Each run is one trace in Tempo, with a
span for each step, an `engine.generate` span for the model call, and a child
span for each of its two turns. The run in the screenshot below hit the
pretend rate limit on its first turn, so that turn's span is long: it holds
the engine's wait before it tried again, and a `turn_retry` event marks the
retry. The tool call, its result, and the cost aren't
spans of their own. They're events, pinned to the span that was open when
they happened.

![A run's trace in Grafana Tempo](./screenshot-trace.png)

## Read Next

- [docs/grafana.md](../../docs/grafana.md) covers the full setup, wiring your
  own app, and what each number means.
- [Lesson 7, Watch It Run](../../docs/learn/07-watch-it-run.md) records a
  trajectory and reads it in the viewer, which is the same stream that this
  example sends to Grafana.
