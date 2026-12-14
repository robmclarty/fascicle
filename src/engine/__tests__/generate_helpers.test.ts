import { describe, expect, it } from 'vitest'
import type { GenerateOptions, GenerateResult, Message } from '../types.js'
import { provider_auth_error, provider_capability_error, provider_error } from '../errors.js'
import {
  aggregate_cost,
  build_initial_messages,
  classify_ai_sdk_error,
  classify_native_error,
  classify_provider_error,
  last_provider_reported,
  split_leading_system_messages,
} from '../generate.js'
import { round6 } from '../pricing.js'
import { retry_with_policy } from '../retry.js'

const opts = (o: Partial<GenerateOptions>): GenerateOptions => o as GenerateOptions

describe('build_initial_messages', () => {
  it('prepends a non-empty system message before a string prompt', () => {
    expect(build_initial_messages(opts({ system: 'be brief', prompt: 'hi' }))).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ])
  })

  it('omits an empty system message', () => {
    expect(build_initial_messages(opts({ system: '', prompt: 'hi' }))).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('copies an array prompt without aliasing', () => {
    const prompt: Message[] = [{ role: 'user', content: 'a' }]
    const out = build_initial_messages(opts({ prompt }))
    expect(out).toEqual(prompt)
    expect(out[0]).not.toBe(prompt[0])
  })
})

describe('classify_provider_error', () => {
  it('passes through non-objects and every already-classified kind', () => {
    expect(classify_provider_error('boom')).toBe('boom')
    expect(classify_provider_error(null)).toBe(null)
    // A conflicting statusCode would re-classify if the kind passthrough failed,
    // so toBe(same ref) proves the already-classified short-circuit wins.
    for (const kind of ['rate_limit', 'provider_5xx', 'network', 'timeout']) {
      const classified = { kind, statusCode: 429, code: 'ECONNRESET' }
      expect(classify_provider_error(classified)).toBe(classified)
    }
  })

  it('does not treat an unknown kind string as already-classified', () => {
    const out = classify_provider_error({ kind: 'mystery', statusCode: 429 }) as { kind?: string }
    expect(out.kind).toBe('rate_limit')
  })

  it('classifies a 429 with no headers and omits absent message/retry_after', () => {
    const err = { statusCode: 429 }
    const out = classify_provider_error(err) as Record<string, unknown>
    expect(out).toEqual({ kind: 'rate_limit', status: 429, cause: err })
    expect('message' in out).toBe(false)
    expect('retry_after_ms' in out).toBe(false)
  })

  it('treats 500 and 599 as 5xx but not 600 or 499', () => {
    expect((classify_provider_error({ status: 500 }) as { kind?: string }).kind).toBe('provider_5xx')
    expect((classify_provider_error({ status: 599 }) as { kind?: string }).kind).toBe('provider_5xx')
    const at600 = { status: 600 }
    expect(classify_provider_error(at600)).toBe(at600) // not 5xx -> passthrough
    const at499 = { status: 499 }
    expect(classify_provider_error(at499)).toBe(at499)
  })

  it('classifies a 429 with Retry-After header into rate_limit', () => {
    const out = classify_provider_error({
      statusCode: 429,
      message: 'slow down',
      responseHeaders: { 'retry-after': '2' },
    }) as Record<string, unknown>
    expect(out).toMatchObject({ kind: 'rate_limit', status: 429, message: 'slow down', retry_after_ms: 2000 })
  })

  it('reads the alternate status field and classifies 5xx', () => {
    const out = classify_provider_error({ status: 503, message: 'unavailable' }) as Record<string, unknown>
    expect(out).toMatchObject({ kind: 'provider_5xx', status: 503, message: 'unavailable' })
  })

  it('omits message for a 5xx error that has none', () => {
    const err = { status: 500 }
    expect(classify_provider_error(err)).toStrictEqual({ kind: 'provider_5xx', status: 500, cause: err })
  })

  it('ignores a non-string Retry-After header', () => {
    const out = classify_provider_error({
      statusCode: 429,
      responseHeaders: { 'retry-after': 2 },
    }) as Record<string, unknown>
    expect('retry_after_ms' in out).toBe(false)
  })

  it('classifies known network error codes', () => {
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED']) {
      const out = classify_provider_error({ code, message: 'net' }) as Record<string, unknown>
      expect(out).toMatchObject({ kind: 'network', message: 'net' })
    }
  })

  it('reads a 5xx Retry-After header into retry_after_ms', () => {
    const err = { statusCode: 503, message: 'overloaded', responseHeaders: { 'retry-after': '2' } }
    expect(classify_provider_error(err)).toStrictEqual({
      kind: 'provider_5xx',
      status: 503,
      message: 'overloaded',
      retry_after_ms: 2000,
      cause: err,
    })
  })

  it("copies the AI SDK's responseBody to body and takes the message its JSON carries", () => {
    // @ai-sdk/amazon-bedrock renders a Bedrock 503 body, which has no type, as `undefined: <message>`.
    const body = '{"message":"Bedrock is unable to process your request."}'
    const err = Object.assign(new Error('undefined: Bedrock is unable to process your request.'), {
      statusCode: 503,
      responseBody: body,
    })
    expect(classify_provider_error(err)).toStrictEqual({
      kind: 'provider_5xx',
      status: 503,
      message: 'Bedrock is unable to process your request.',
      body,
      cause: err,
    })
  })

  it('reads the message under error in a responseBody, as a string or an object', () => {
    for (const body of ['{"error":{"message":"Overloaded"}}', '{"error":"Overloaded"}']) {
      const out = classify_provider_error({ statusCode: 529, message: 'sdk text', responseBody: body })
      expect(out, body).toMatchObject({ message: 'Overloaded', body })
    }
  })

  it("keeps the error's message when its responseBody isn't JSON or carries none", () => {
    for (const body of ['<html>502 Bad Gateway</html>', '{"code":502}', '']) {
      const out = classify_provider_error({ statusCode: 502, message: 'Bad Gateway', responseBody: body })
      expect(out, body).toMatchObject({ message: 'Bad Gateway', body })
    }
  })

  it("copies a native adapter's body and keeps its message, which names the provider", () => {
    const body = '{"error":{"message":"Overloaded"}}'
    const out = classify_provider_error({ status: 529, message: 'anthropic API error 529: Overloaded', body })
    expect(out).toMatchObject({ message: 'anthropic API error 529: Overloaded', body })
  })

  it('prefers responseBody over body and ignores a body that is not a string', () => {
    expect(classify_provider_error({ status: 503, responseBody: 'sdk', body: 'native' })).toMatchObject({ body: 'sdk' })
    const out = classify_provider_error({ status: 503, responseBody: 7, body: { a: 1 } }) as Record<string, unknown>
    expect('body' in out).toBe(false)
    // An array would read as its one JSON string if it reached the parser.
    const listed = classify_provider_error({ status: 503, message: 'sdk', responseBody: ['{"message":"x"}'] })
    expect(listed).toMatchObject({ message: 'sdk' })
  })

  it('omits a message that is not a string', () => {
    const out = classify_provider_error({ status: 500, message: 42 }) as Record<string, unknown>
    expect('message' in out).toBe(false)
  })

  it("classifies undici's codes and ECONNRESET, on the error and on its cause, as network", () => {
    for (const code of ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ECONNRESET']) {
      const bare = { code, message: 'net' }
      expect(classify_provider_error(bare), code).toStrictEqual({
        kind: 'network',
        message: 'net',
        cause: bare,
      })
      // The AI SDK's APICallError for a failed fetch keeps undici's error as its cause.
      const wrapped = new Error('Cannot connect to API: Headers Timeout Error', {
        cause: Object.assign(new Error('Headers Timeout Error'), { code }),
      })
      expect(classify_provider_error(wrapped), `cause ${code}`).toStrictEqual({
        kind: 'network',
        message: 'Cannot connect to API: Headers Timeout Error',
        cause: wrapped,
      })
    }

    // A cause with no network code, or none at all, leaves the error alone.
    const plain = new Error('boom', { cause: new Error('inner') })
    expect(classify_provider_error(plain)).toBe(plain)
    const coded = new Error('boom', { cause: Object.assign(new Error('inner'), { code: 'EACCES' }) })
    expect(classify_provider_error(coded)).toBe(coded)
    const primitive = new Error('boom', { cause: 'ECONNRESET' })
    expect(classify_provider_error(primitive)).toBe(primitive)
    const nulled = new Error('boom', { cause: null })
    expect(classify_provider_error(nulled)).toBe(nulled)
  })

  it('retries each of those failures, on the error or wrapped in its cause', async () => {
    for (const code of ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ECONNRESET']) {
      const coded = Object.assign(new Error('other side closed'), { code })
      const failures = [coded, new Error('Cannot connect to API: other side closed', { cause: coded })]
      let attempts = 0
      const result = await retry_with_policy(
        async () => {
          attempts += 1
          const failure = failures[attempts - 1]
          if (failure !== undefined) throw classify_provider_error(failure)
          return 'ok'
        },
        { max_attempts: 3, initial_delay_ms: 0, max_delay_ms: 0, retry_on: ['network'] },
      )
      expect(result, code).toBe('ok')
      expect(attempts, code).toBe(3)
    }
  })

  it('finds a network code anywhere down the chain of causes', () => {
    // ai-sdk-ollama: OllamaError > fetch's TypeError > the error with the code.
    const every_address = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' })
    const ollama_error = new Error('fetch failed', { cause: new TypeError('fetch failed', { cause: every_address }) })
    expect(classify_provider_error(ollama_error)).toStrictEqual({
      kind: 'network',
      message: 'fetch failed',
      cause: ollama_error,
    })
    const deeper = new Error('a', { cause: new Error('b', { cause: new Error('c', { cause: every_address }) }) })
    expect(classify_provider_error(deeper)).toMatchObject({ kind: 'network' })
  })

  it('stops at a chain of causes that leads back to itself', () => {
    const looped = new Error('loop')
    Object.defineProperty(looped, 'cause', { value: new Error('back', { cause: looped }) })
    expect(classify_provider_error(looped)).toBe(looped)
  })

  it('omits message for a network error that has none', () => {
    const err = { code: 'ECONNRESET' }
    expect(classify_provider_error(err)).toStrictEqual({ kind: 'network', cause: err })
  })

  it('passes through an unclassifiable error object', () => {
    const err = { statusCode: 400, message: 'bad request' }
    expect(classify_provider_error(err)).toBe(err)
  })
})

describe('classify_native_error', () => {
  it('makes a native 500 that refuses an image a capability error, quoting the body', () => {
    const err = Object.assign(new Error('ollama API error 500: image input is not supported'), {
      status: 500,
      body: '{"error":"image input is not supported"}',
    })
    const out = classify_native_error('ollama')(err)
    expect(out).toBeInstanceOf(provider_capability_error)
    expect(out).toMatchObject({
      provider: 'ollama',
      capability: 'image_input',
      message:
        "provider 'ollama' does not support 'image_input': the model refused the image (image input is not supported): send it to a model that takes images, or drop the image part",
    })
    expect((out as provider_capability_error).cause).toBe(err)
  })

  it('falls back to the error message when the body carries none', () => {
    const err = Object.assign(new Error('lmstudio API error 400: This model does not support images'), {
      status: 400,
      body: 'not json',
    })
    expect(classify_native_error('lmstudio')(err)).toMatchObject({
      message:
        "provider 'lmstudio' does not support 'image_input': the model refused the image (lmstudio API error 400: This model does not support images): send it to a model that takes images, or drop the image part",
    })
  })

  it('classifies everything else with classify_provider_error by default', () => {
    const down = { status: 503 }
    expect(classify_native_error('ollama')(down)).toStrictEqual({ kind: 'provider_5xx', status: 503, cause: down })
    const typed = new provider_error('openrouter API error 400: bad field', { status: 400 })
    expect(classify_native_error('openrouter')(typed)).toBe(typed)
    expect(classify_native_error('ollama')('text')).toBe('text')
    expect(classify_native_error('ollama')(null)).toBe(null)
  })

  it("keeps a bespoke classifier for whatever isn't a refused image", () => {
    const seen: unknown[] = []
    const bespoke = (err: unknown): unknown => {
      seen.push(err)
      return { kind: 'network' }
    }
    const classify = classify_native_error('custom', bespoke)
    const odd = { weird: true }
    expect(classify(odd)).toStrictEqual({ kind: 'network' })
    const refused = Object.assign(new Error('image input is not supported'), { status: 500 })
    expect(classify(refused)).toBeInstanceOf(provider_capability_error)
    const classified = { kind: 'provider_5xx', message: 'image input is not supported' }
    expect(classify(classified)).toStrictEqual({ kind: 'network' })
    expect(seen).toStrictEqual([odd, classified])
  })

  it('leaves a capability error the engine threw as it is', () => {
    const own = new provider_capability_error('ollama', 'image_input', 'does not support images here')
    expect(classify_native_error('ollama')(own)).toBe(own)
  })
})

describe('classify_ai_sdk_error', () => {
  const anthropic = classify_ai_sdk_error('anthropic')

  it('makes a 401 a provider_auth_error with the SDK error as its cause and the body\'s message as its detail', () => {
    const err = Object.assign(new Error('Unauthorized'), {
      statusCode: 401,
      responseBody: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    })
    const out = anthropic(err)
    expect(out).toBeInstanceOf(provider_auth_error)
    expect(out).toMatchObject({
      provider: 'anthropic',
      message: 'anthropic authentication failed (401): invalid x-api-key: check providers.anthropic.api_key',
      refresh_command: undefined,
    })
    expect((out as provider_auth_error).cause).toBe(err)
  })

  it("reads a Bedrock 403's message off its body rather than the SDK's `undefined:` rendering", () => {
    const body = '{"message":"The security token included in the request is invalid."}'
    const err = Object.assign(new Error('undefined: The security token included in the request is invalid.'), {
      statusCode: 403,
      responseBody: body,
    })
    const out = classify_ai_sdk_error('bedrock')(err)
    expect(out).toBeInstanceOf(provider_error)
    expect(out).toMatchObject({
      message:
        'bedrock API error 403: The security token included in the request is invalid: the credentials lack access to this model or endpoint',
      status: 403,
      body,
      cause: err,
    })
  })

  it('types every 4xx from 400 to 499, and only those', () => {
    for (const status of [400, 404, 422, 499]) {
      const err = { statusCode: status, message: 'nope' }
      const out = classify_ai_sdk_error('openai')(err)
      expect(out, String(status)).toBeInstanceOf(provider_error)
      expect(out, String(status)).toMatchObject({ status, cause: err })
    }
    for (const status of [399, 600]) {
      const err = { statusCode: status, message: 'nope' }
      expect(anthropic(err), String(status)).toBe(err)
    }
  })

  it('keeps the SDK message when the body carries none, and says so when there is no message at all', () => {
    expect(anthropic({ statusCode: 400, message: 'Bad Request', responseBody: '<html>400</html>' })).toMatchObject({
      message: 'anthropic API error 400: Bad Request',
      body: '<html>400</html>',
    })
    const bare = anthropic({ statusCode: 400 }) as provider_error
    expect(bare.message).toBe('anthropic API error 400: (no detail)')
    expect(bare.body).toBeUndefined()
    expect((anthropic({ statusCode: 400, message: 'x', responseBody: 7 }) as provider_error).body).toBeUndefined()
  })

  it('leaves a 429, a 5xx, and a network failure to classify_provider_error', () => {
    const limited = { statusCode: 429 }
    expect(anthropic(limited)).toStrictEqual({ kind: 'rate_limit', status: 429, cause: limited })
    const down = { statusCode: 500 }
    expect(anthropic(down)).toStrictEqual({ kind: 'provider_5xx', status: 500, cause: down })
    const reset = { code: 'ECONNRESET' }
    expect(anthropic(reset)).toStrictEqual({ kind: 'network', cause: reset })
  })

  it('makes a refused image a capability error, so a 500 that no retry can change is not retried', () => {
    const err = Object.assign(new Error('image input is not supported'), { statusCode: 500 })
    const out = classify_ai_sdk_error('ollama')(err)
    expect(out).toBeInstanceOf(provider_capability_error)
    expect(out).toMatchObject({
      provider: 'ollama',
      capability: 'image_input',
      message:
        "provider 'ollama' does not support 'image_input': the model refused the image (image input is not supported): send it to a model that takes images, or drop the image part",
    })
    expect((out as provider_capability_error).cause).toBe(err)
    expect(Object.keys(out as object)).not.toContain('cause')
  })

  it('reads the refusal off the body, at any status, and leaves every other 500 a provider_5xx', () => {
    const from_body = Object.assign(new Error('Bad Request'), {
      statusCode: 400,
      responseBody: '{"error":{"message":"This model does not support image inputs."}}',
    })
    expect(classify_ai_sdk_error('openai')(from_body)).toBeInstanceOf(provider_capability_error)

    const other = Object.assign(new Error('model runner has unexpectedly stopped'), { statusCode: 500 })
    expect(classify_ai_sdk_error('ollama')(other)).toMatchObject({ kind: 'provider_5xx', status: 500 })
    const near = Object.assign(new Error('this endpoint does not support imagery'), { statusCode: 500 })
    expect(classify_ai_sdk_error('ollama')(near)).toMatchObject({ kind: 'provider_5xx' })
  })

  it("names the URL that the SDK couldn't reach, in the words the native transport uses", () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' })
    const err = Object.assign(new Error('Cannot connect to API: connect ECONNREFUSED 127.0.0.1:11434', { cause: refused }), {
      url: 'http://localhost:11434/api/chat',
    })
    expect(classify_ai_sdk_error('ollama')(err)).toStrictEqual({
      kind: 'network',
      message:
        'ollama could not be reached at http://localhost:11434/api/chat: connect ECONNREFUSED 127.0.0.1:11434: check base_url, and that the server is running (ollama serve)',
      cause: err,
    })
    // Node's AggregateError for a host whose every address refused has no message.
    const every_address = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' })
    const sdk = Object.assign(new Error('Cannot connect to API: ', { cause: every_address }), {
      url: 'https://api.anthropic.com/v1/messages',
    })
    expect(anthropic(sdk)).toMatchObject({
      kind: 'network',
      message:
        'anthropic could not be reached at https://api.anthropic.com/v1/messages: ECONNREFUSED: check base_url, and that the server is running',
    })
    // A code on the SDK error itself, with no cause, names the error's own text.
    const bare = Object.assign(new Error('socket hang up'), {
      code: 'ECONNRESET',
      url: 'https://api.anthropic.com/v1/messages',
    })
    expect(anthropic(bare)).toMatchObject({
      message:
        'anthropic could not be reached at https://api.anthropic.com/v1/messages: socket hang up (ECONNRESET): check base_url, and that the server is running',
    })
    // With no URL the SDK's message stays, and a 5xx's url never renames it.
    const no_url = new Error('Cannot connect to API: other side closed', { cause: refused })
    expect(anthropic(no_url)).toStrictEqual({
      kind: 'network',
      message: 'Cannot connect to API: other side closed',
      cause: no_url,
    })
    const down = { statusCode: 503, message: 'Service Unavailable', url: 'https://api.anthropic.com/v1/messages' }
    expect(anthropic(down)).toMatchObject({ kind: 'provider_5xx', message: 'Service Unavailable' })
  })

  it('leaves a retry kind, and a native network failure, as they are', () => {
    for (const kind of ['rate_limit', 'provider_5xx', 'network', 'timeout']) {
      const classified = { kind, statusCode: 404, code: 'ECONNRESET', url: 'http://x' }
      expect(anthropic(classified), kind).toBe(classified)
    }
    // An unknown kind with a retryable status still retries, as classify_provider_error has it.
    const odd = { kind: 'mystery', statusCode: 429 }
    expect(anthropic(odd)).toStrictEqual({ kind: 'rate_limit', status: 429, cause: odd })
  })

  it('names the URL in the message that an exhausted retry ends with', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' })
    const err = Object.assign(new Error('Cannot connect to API: connect ECONNREFUSED 127.0.0.1:11434', { cause: refused }), {
      url: 'http://localhost:11434/api/chat',
    })
    const classify = classify_ai_sdk_error('ollama')
    const out: unknown = await retry_with_policy(
      async () => {
        throw classify(err)
      },
      { max_attempts: 2, initial_delay_ms: 0, max_delay_ms: 0, retry_on: ['network'] },
    ).catch((e: unknown) => e)
    expect(out).toBeInstanceOf(provider_error)
    expect((out as provider_error).message).toBe(
      'network after 2 attempts: ollama could not be reached at http://localhost:11434/api/chat: connect ECONNREFUSED 127.0.0.1:11434: check base_url, and that the server is running (ollama serve)',
    )
  })

  it('reads no status off a cause, which the adapter that knows the shape lifts', () => {
    // ai-sdk-ollama keeps the status there; the ollama adapter gives the error a statusCode.
    const response_error = Object.assign(new Error("model 'nope' not found"), { status_code: 404 })
    const err = new Error("model 'nope' not found", { cause: response_error })
    expect(classify_ai_sdk_error('ollama')(err)).toBe(err)
  })

  it('passes through anything already typed, and anything without a numeric status', () => {
    const typed = new provider_error('bad request', { status: 400 })
    const marked = { kind: 'mystery', statusCode: 404 }
    const no_status = new Error('boom')
    const null_cause = new Error('boom', { cause: null })
    const string_cause = new Error('boom', { cause: 'ECONNRESET' })
    const string_status = new Error('boom', { cause: { status_code: '404' } })
    for (const value of [typed, marked, no_status, null_cause, string_cause, string_status, 'boom', null, undefined]) {
      expect(anthropic(value)).toBe(value)
    }
  })
})

describe('split_leading_system_messages', () => {
  it('returns the list untouched (no system key) when there is no leading system run', () => {
    const messages: Message[] = [
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'mid-conversation system' },
    ]
    const out = split_leading_system_messages(messages)
    // system_parts is empty, so the early guard returns the original list; a
    // dropped guard would emit system:'' and hoist nothing.
    expect('system' in out).toBe(false)
    expect(out.messages).toEqual(messages)
  })

  it('returns the list untouched when every message is system (hoisting would empty messages)', () => {
    const messages: Message[] = [
      { role: 'system', content: 'a' },
      { role: 'system', content: 'b' },
    ]
    const out = split_leading_system_messages(messages)
    // rest is empty, so the guard (|| not &&) fires and nothing is hoisted;
    // both parts of the OR and the guard block are exercised here.
    expect('system' in out).toBe(false)
    expect(out.messages).toEqual(messages)
  })

  it('hoists a leading system run and returns the remaining messages', () => {
    const messages: Message[] = [
      { role: 'system', content: 'a' },
      { role: 'system', content: 'b' },
      { role: 'user', content: 'hi' },
    ]
    const out = split_leading_system_messages(messages)
    // Exact join separator ('\n\n') and the full two-message run: a -= 1 loop
    // step or a '' separator would change this value.
    expect(out.system).toBe('a\n\nb')
    expect(out.messages).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('stops the leading run at the first non-system message', () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'later' },
    ]
    const out = split_leading_system_messages(messages)
    expect(out.system).toBe('sys')
    expect(out.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'later' },
    ])
  })
})

const step = (cost: GenerateResult['steps'][number]['cost']): GenerateResult['steps'][number] =>
  ({ index: 0, text: '', tool_calls: [], usage: { input_tokens: 0, output_tokens: 0 }, finish_reason: 'stop', ...(cost !== undefined ? { cost } : {}) })

describe('round6 and aggregate_cost', () => {
  it('rounds to six decimal places', () => {
    expect(round6(0.123456789)).toBe(0.123457)
  })

  it('sums step costs including optional cached/cache_write/reasoning fields', () => {
    const out = aggregate_cost(
      [
        step({ total_usd: 0.1, input_usd: 0.06, output_usd: 0.04, currency: 'USD', is_estimate: true, cached_input_usd: 0.01, cache_write_usd: 0.005, reasoning_usd: 0.02 }),
        step({ total_usd: 0.2, input_usd: 0.12, output_usd: 0.08, currency: 'USD', is_estimate: true, cached_input_usd: 0.03 }),
      ],
      'anthropic',
    )
    expect(out).toMatchObject({
      total_usd: 0.3,
      input_usd: 0.18,
      output_usd: 0.12,
      currency: 'USD',
      cached_input_usd: 0.04,
      cache_write_usd: 0.005,
      reasoning_usd: 0.02,
    })
  })

  it('omits optional cost fields no step reported', () => {
    const out = aggregate_cost([step({ total_usd: 0.1, input_usd: 0.06, output_usd: 0.04, currency: 'USD', is_estimate: true })], 'anthropic')
    expect('cached_input_usd' in (out ?? {})).toBe(false)
    expect('cache_write_usd' in (out ?? {})).toBe(false)
    expect('reasoning_usd' in (out ?? {})).toBe(false)
  })

  it('returns undefined when no step has a cost and the provider is paid', () => {
    expect(aggregate_cost([step(undefined)], 'anthropic')).toBeUndefined()
  })

  it('returns a zero USD estimate for a free provider with steps but no cost', () => {
    expect(aggregate_cost([step(undefined)], 'ollama')).toMatchObject({
      total_usd: 0,
      currency: 'USD',
      is_estimate: true,
    })
  })

  it('returns undefined for a free provider with no steps at all', () => {
    expect(aggregate_cost([], 'ollama')).toBeUndefined()
  })
})

describe('last_provider_reported', () => {
  const reported_step = (
    index: number,
    provider_reported?: Record<string, unknown>,
  ): GenerateResult['steps'][number] => ({
    ...step(undefined),
    index,
    ...(provider_reported !== undefined ? { provider_reported } : {}),
  })

  it('returns undefined when no step reported anything', () => {
    expect(last_provider_reported([])).toBeUndefined()
    expect(last_provider_reported([reported_step(0), reported_step(1)])).toBeUndefined()
  })

  it('takes the payload of the last reporting step', () => {
    const first = { bedrock: { trace: 'first' } }
    const last = { bedrock: { trace: 'last' } }
    expect(
      last_provider_reported([reported_step(0, first), reported_step(1, last)]),
    ).toBe(last)
  })

  it('skips back over later steps that reported nothing', () => {
    const first = { bedrock: { trace: 'first' } }
    expect(
      last_provider_reported([reported_step(0, first), reported_step(1), reported_step(2)]),
    ).toBe(first)
  })
})
