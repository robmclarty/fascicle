# otel-grafana

**What it teaches:** how to send an agent's traces and metrics to an OpenTelemetry backend, and chart them on a Grafana dashboard.

**Use this when** you want dashboards for token use, turn time, cost, and retries.

![The bundled Grafana dashboard](./screenshot.png)

Everything Fascicle knows about a run travels on one trajectory stream. `create_otel_trajectory_logger` (from `fascicle/otel`) turns that stream into OpenTelemetry spans. With `metrics: true`, it also records the standard GenAI metrics: token usage, model turn duration, tool duration, estimated cost, and the retries the engine absorbed. Register the OpenTelemetry SDK once at startup, hand the logger to `run`, and any OpenTelemetry backend can chart the results. This example ships them to Grafana's all-in-one image.

The model is a canned provider inside the process. It has pretend latency, token counts, one tool call per run, and an occasional simulated rate limit, so no API key is needed. A real provider works the same way, because the logger watches the run, not the provider.

## What You Need

Docker, to run the Grafana all-in-one image. No API key.

## Flow

```text
chain
├─ advice      pass each question to the planner through ctx.call
│  └─ planner  the only model boundary, spans for each turn and tool call
└─ output      step
```

## Run

Start the Grafana OpenTelemetry stack with Docker, then run the example:

```bash
docker run --rm -p 3000:3000 -p 4318:4318 grafana/otel-lgtm
pnpm exec tsx examples/otel-grafana/main.ts
```

Then open <http://localhost:3000> and import [dashboard.json](./dashboard.json) (Dashboards, then New, then Import). [docs/grafana.md](../../docs/grafana.md) walks through every step in detail.

The traces land next to the metrics. Each run is one trace in Tempo, with the model turns and the tool call as child spans.

![A run's trace in Grafana Tempo](./screenshot-trace.png)

## Read Next

- [Grafana](../../docs/grafana.md): the full setup.
- [Lesson 7: Watch It Run](../../docs/learn/07-watch-it-run.md).
