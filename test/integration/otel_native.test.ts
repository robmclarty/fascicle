/**
 * The OpenTelemetry bridge over a real native generate.
 *
 * The bridge's own tests drive the trajectory logger by hand. This one runs
 * a native Ollama generate through the public `fascicle` engine with fetch
 * stubbed, hands it the `fascicle/otel` logger, and reads what an exporter
 * receives. A native transport never constructs the AI SDK's telemetry, so
 * every span and metric here comes from the engine's own trajectory, and the
 * test fails if the native path loads `@ai-sdk/otel` or `ai` at all.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { SpanStatusCode } from '@opentelemetry/api'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricData,
} from '@opentelemetry/sdk-metrics'
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace'
import { create_engine, define_tool } from 'fascicle'
import { create_otel_trajectory_logger } from 'fascicle/otel'

const loaded = vi.hoisted(() => ({ peers: [] as string[] }))

vi.mock('@ai-sdk/otel', () => {
  loaded.peers.push('@ai-sdk/otel')
  return {}
})

vi.mock('ai', () => {
  loaded.peers.push('ai')
  return {}
})

const MODEL = 'llama3.2'

const TOOL_CALL_STREAM: ReadonlyArray<Record<string, unknown>> = [
  {
    model: MODEL,
    message: {
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Ottawa' } } }],
    },
    done: false,
  },
  {
    model: MODEL,
    message: { role: 'assistant', content: '' },
    done: true,
    done_reason: 'stop',
    prompt_eval_count: 30,
    eval_count: 18,
  },
]

const TEXT_STREAM: ReadonlyArray<Record<string, unknown>> = [
  { model: MODEL, message: { role: 'assistant', content: 'Sunny ' }, done: false },
  { model: MODEL, message: { role: 'assistant', content: 'in Ottawa' }, done: false },
  {
    model: MODEL,
    message: { role: 'assistant', content: '' },
    done: true,
    done_reason: 'stop',
    prompt_eval_count: 50,
    eval_count: 7,
  },
]

/** An NDJSON response body the way the Ollama daemon streams `/api/chat`. */
function ndjson_response(frames: ReadonlyArray<Record<string, unknown>>): Response {
  const payload = frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n'
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  })
}

/** Stubs the global fetch to answer each call with the next queued response. */
function stub_fetch_queue(responses: Response[]): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
    const next = responses.shift()
    if (next === undefined) throw new Error('fetch queue exhausted')
    return next
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

/** A tracer and a meter whose output the test reads back in memory. */
function otel_harness(): {
  readonly provider: TracerProvider
  readonly spans: InMemorySpanExporter
  readonly meters: MeterProvider
  readonly flush_metrics: () => Promise<MetricData[]>
} {
  const spans = new InMemorySpanExporter()
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
  })
  const metric_exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const reader = new PeriodicExportingMetricReader({
    exporter: metric_exporter,
    exportIntervalMillis: 3_600_000,
  })
  const meters = new MeterProvider({ readers: [reader] })
  return {
    provider,
    spans,
    meters,
    flush_metrics: async () => {
      await meters.forceFlush()
      const collected = metric_exporter.getMetrics()
      const last = collected[collected.length - 1]
      return last?.scopeMetrics.flatMap((s) => s.metrics) ?? []
    },
  }
}

/** The one finished span with this name, or a thrown error naming the count. */
function only_span(spans: ReadonlyArray<ReadableSpan>, name: string): ReadableSpan {
  const found = spans.filter((s) => s.name === name)
  const [span] = found
  if (found.length !== 1 || span === undefined) {
    throw new Error(`expected exactly one ${name} span, got ${found.length}`)
  }
  return span
}

/** The collected metric with this name, or a thrown error. */
function metric(collected: ReadonlyArray<MetricData>, name: string): MetricData {
  const found = collected.find((m) => m.descriptor.name === name)
  if (found === undefined) throw new Error(`no metric named ${name}`)
  return found
}

/** A histogram data point's sum, read structurally off the SDK's union. */
function histogram_sum(point: MetricData['dataPoints'][number] | undefined): number | undefined {
  if (point === undefined) throw new Error('no data point')
  const value: unknown = point.value
  if (typeof value !== 'object' || value === null || !('sum' in value)) {
    throw new Error('not a histogram point')
  }
  return typeof value.sum === 'number' ? value.sum : undefined
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fascicle/otel over a native generate', () => {
  it('turns a two-turn native tool call into spans, events, and metrics', async () => {
    const fetch_mock = stub_fetch_queue([
      ndjson_response(TOOL_CALL_STREAM),
      ndjson_response(TEXT_STREAM),
    ])
    const otel = otel_harness()
    const trajectory = create_otel_trajectory_logger({
      tracer: otel.provider.getTracer('otel-native'),
      metrics: { meter: otel.meters.getMeter('otel-native') },
    })
    const engine = create_engine({
      providers: { ollama: { base_url: 'http://localhost:11434', transport: 'native' } },
      // Native transports ignore this; it is on to show that asking for the
      // SDK's telemetry still loads nothing from the SDK on a native call.
      defaults: { ai_sdk_telemetry: { enabled: true } },
    })
    const get_weather = define_tool({
      name: 'get_weather',
      description: 'Look up current weather for a city',
      input_schema: z.object({ city: z.string() }),
      execute: () => 'sunny',
    })

    const result = await engine.generate({
      provider: 'ollama',
      model: MODEL,
      prompt: 'What is the weather in Ottawa?',
      tools: [get_weather],
      trajectory,
    })

    expect(result.content).toBe('Sunny in Ottawa')
    expect(fetch_mock).toHaveBeenCalledTimes(2)
    expect(loaded.peers).toStrictEqual([])

    const finished = otel.spans.getFinishedSpans()
    const generate = only_span(finished, 'engine.generate')
    const steps = finished.filter((s) => s.name === 'engine.generate.step')
    expect(steps).toHaveLength(2)
    expect(finished.map((s) => s.name).toSorted()).toStrictEqual([
      'engine.generate',
      'engine.generate.step',
      'engine.generate.step',
    ])

    expect(generate.attributes['fascicle.provider']).toBe('ollama')
    expect(generate.attributes['fascicle.model_id']).toBe(MODEL)
    expect(generate.status.code).toBe(SpanStatusCode.UNSET)
    for (const step of steps) {
      expect(step.parentSpanContext?.spanId).toBe(generate.spanContext().spanId)
      expect(step.spanContext().traceId).toBe(generate.spanContext().traceId)
    }

    const tool_step = steps.find((s) => s.attributes['fascicle.index'] === 0)
    const text_step = steps.find((s) => s.attributes['fascicle.index'] === 1)
    const tool_events = (tool_step?.events ?? []).map((e) => e.name)
    expect(tool_events).toContain('request_sent')
    expect(tool_events).toContain('response_received')
    expect(tool_events).toContain('tool_call')
    expect(tool_events).toContain('tool_result')
    const call = tool_step?.events.find((e) => e.name === 'tool_call')
    expect(call?.attributes?.['fascicle.name']).toBe('get_weather')
    expect(call?.attributes?.['fascicle.input']).toBe('{"city":"Ottawa"}')
    const text_events = (text_step?.events ?? []).map((e) => e.name)
    expect(text_events).toContain('response_received')
    expect(text_events).not.toContain('tool_call')

    const collected = await otel.flush_metrics()
    const tokens = metric(collected, 'gen_ai.client.token.usage')
    const input = tokens.dataPoints.find((p) => p.attributes['gen_ai.token.type'] === 'input')
    const output = tokens.dataPoints.find((p) => p.attributes['gen_ai.token.type'] === 'output')
    expect(input?.attributes['gen_ai.provider.name']).toBe('ollama')
    expect(input?.attributes['gen_ai.request.model']).toBe(MODEL)
    expect(histogram_sum(input)).toBe(80)
    expect(histogram_sum(output)).toBe(25)

    const duration = metric(collected, 'gen_ai.client.operation.duration')
    expect(duration.dataPoints[0]?.attributes['gen_ai.provider.name']).toBe('ollama')
    expect(histogram_sum(duration.dataPoints[0])).toBeGreaterThanOrEqual(0)

    const tool_duration = metric(collected, 'gen_ai.execute_tool.duration')
    expect(tool_duration.dataPoints[0]?.attributes['gen_ai.tool.name']).toBe('get_weather')
  })
})
