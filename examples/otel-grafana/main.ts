/**
 * otel-grafana: watch an agent's traces and metrics on a Grafana dashboard.
 *
 * Everything Fascicle knows about a run travels on one trajectory stream.
 * `create_otel_trajectory_logger` (from `fascicle/otel`) turns that stream
 * into OpenTelemetry spans and, with `metrics: true`, standard GenAI metric
 * instruments: token usage, model turn duration, tool duration, estimated
 * cost, and retries the engine absorbed. Register the OpenTelemetry SDK once
 * at startup, hand the logger to `run`, and any OTel-speaking backend can
 * chart the results; this example ships them to Grafana's all-in-one image.
 *
 * The model is a canned in-process provider with pretend latency, token
 * counts, one tool call per run, and an occasional simulated rate limit, so
 * no API key is needed. Swapping in a real provider changes nothing below:
 * the logger observes the run, not the provider.
 *
 * Prereqs: Docker, with the Grafana OTel stack listening on localhost:
 *   docker run --rm -p 3000:3000 -p 4318:4318 grafana/otel-lgtm
 *
 * Run directly:
 *   pnpm exec tsx examples/otel-grafana/main.ts
 *
 * Then open http://localhost:3000 and import
 * examples/otel-grafana/dashboard.json (Dashboards > New > Import).
 * docs/grafana.md walks through every step in detail.
 */

import { setTimeout as sleep } from 'node:timers/promises'

import { metrics as otel_metrics, trace as otel_trace } from '@opentelemetry/api'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { z } from 'zod'

import { chain, create_engine, define_tool, model_step, run } from 'fascicle'
import { create_otel_trajectory_logger } from 'fascicle/otel'
import type { ProviderFactory, TurnResult } from 'fascicle'

// Where the local collector listens. The exporters read the same variable
// themselves; this copy only feeds the preflight check and the final hint.
const OTLP_BASE = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? 'http://localhost:4318'

// --- OpenTelemetry plumbing, registered once at startup -------------------
//
// The exporters default to the standard local OTLP address (localhost:4318),
// which is where the grafana/otel-lgtm container listens. `service.name` is
// the label Grafana groups everything under.

const resource = resourceFromAttributes({ 'service.name': 'trip-planner' })

const meter_provider = new MeterProvider({
  resource,
  readers: [
    new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter(),
      exportIntervalMillis: 2_000,
    }),
  ],
})
otel_metrics.setGlobalMeterProvider(meter_provider)

const tracer_provider = new TracerProvider({
  resource,
  spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
})
otel_trace.setGlobalTracerProvider(tracer_provider)

// --- A pretend model and one tool, so the example needs no API key --------

const fetch_forecast = define_tool({
  name: 'fetch_forecast',
  description: 'Look up the weather forecast for a city.',
  input_schema: z.object({ city: z.string() }),
  execute: async ({ city }) => {
    await sleep(40 + Math.random() * 120)
    return { city, forecast: 'sunny, 24 C' }
  },
})

let turn_count = 0

// The system prompt and the tool's schema, which every turn sends first.
const PROMPT_PREFIX_TOKENS = 1_200

/**
 * What one pretend turn used, shaped like a provider that caches its prompt.
 *
 * The first turn writes the shared prefix to the cache and later turns read
 * it back, as a real tool loop does. Every tenth turn finds the entry expired
 * and writes it again, so the cache panel shows the odd miss. Input counts
 * include the cached and written tokens, as Anthropic reports them.
 */
function demo_usage(step_index: number) {
  const fresh = (step_index === 0 ? 40 : 160) + Math.round(Math.random() * 80)
  const misses = turn_count === 1 || turn_count % 10 === 0
  return {
    input_tokens: PROMPT_PREFIX_TOKENS + fresh,
    output_tokens: 30 + Math.round(Math.random() * 90),
    cached_input_tokens: misses ? 0 : PROMPT_PREFIX_TOKENS,
    cache_write_tokens: misses ? PROMPT_PREFIX_TOKENS : 0,
  }
}

const create_demo_provider: ProviderFactory = () => ({
  kind: 'native',
  name: 'demo',
  supports: (capability) => capability === 'text' || capability === 'tools',
  async invoke_turn(req) {
    turn_count += 1
    // Every ninth turn fails like a real 429 so the engine's retry policy
    // absorbs it and the dashboard's retry panel has data.
    if (turn_count % 9 === 0) {
      throw Object.assign(new Error('demo: simulated rate limit'), { status: 429 })
    }
    await sleep(150 + Math.random() * 450)
    const usage = demo_usage(req.step_index)
    if (req.step_index === 0) {
      return {
        text: '',
        tool_calls: [
          { id: `call_${turn_count}`, name: 'fetch_forecast', input: { city: 'Lisbon' } },
        ],
        finish_reason: 'tool_calls',
        usage,
      } satisfies TurnResult
    }
    return {
      text: 'Sunny all weekend. Pack light layers and walk the castle early.',
      tool_calls: [],
      finish_reason: 'stop',
      usage,
    } satisfies TurnResult
  },
})

// --- The agent and its surrounding flow, same as any Fascicle app ---------

const engine = create_engine({
  providers: { demo: {} },
  custom_providers: { demo: create_demo_provider },
  defaults: { provider: 'demo', model: 'trip-model-1' },
  pricing: {
    'demo:trip-model-1': {
      input_per_million: 3,
      output_per_million: 15,
      cached_input_per_million: 0.3,
      cache_write_per_million: 3.75,
    },
  },
})

const planner = model_step({
  engine,
  system: 'You are a trip planner. Check the forecast before advising.',
  tools: [fetch_forecast],
  id: 'planner',
})

const flow = chain<string, 'question'>('question')
  .step('advice', ({ question }, ctx) => ctx.call(planner, question))
  .output(({ advice }) => advice)

const QUESTIONS = [
  'What should I pack for a weekend in Lisbon?',
  'Is Saturday better than Sunday for the coastal walk?',
  'Do I need a rain jacket for the old town?',
  'Should we book the rooftop dinner or the courtyard one?',
]

export async function run_otel_grafana(runs = 20): Promise<{ completed: number }> {
  // One logger for the whole program: it feeds every run's spans and metric
  // points to whatever the global OTel providers were configured with above.
  const trajectory = create_otel_trajectory_logger({ metrics: true })
  let completed = 0
  for (let i = 0; i < runs; i += 1) {
    const question = QUESTIONS[i % QUESTIONS.length] ?? ''
    await run(flow, question, { install_signal_handlers: false, trajectory })
    completed += 1
    if (completed % 5 === 0) console.log(`ran ${completed}/${runs} flows`)
  }
  return { completed }
}

async function collector_is_up(): Promise<boolean> {
  try {
    await fetch(OTLP_BASE, { signal: AbortSignal.timeout(2_000) })
    return true
  } catch {
    return false
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  const main = async (): Promise<void> => {
    if (!(await collector_is_up())) {
      console.error(`No OpenTelemetry collector is answering at ${OTLP_BASE}.`)
      console.error('Start the local Grafana stack first:')
      console.error('  docker run --rm -p 3000:3000 -p 4318:4318 grafana/otel-lgtm')
      process.exit(1)
    }
    const { completed } = await run_otel_grafana()
    await engine.dispose()
    // Shutdown flushes whatever the batching exporters are still holding.
    await tracer_provider.shutdown()
    await meter_provider.shutdown()
    console.log(`Sent traces and metrics for ${completed} runs to ${OTLP_BASE}.`)
    console.log('Open http://localhost:3000, then Dashboards > New > Import,')
    console.log('and upload examples/otel-grafana/dashboard.json to see them.')
  }
  main().catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })
}
