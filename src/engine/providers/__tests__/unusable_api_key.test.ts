/**
 * A key that can't travel in a header, such as one pasted with a line break
 * inside it, is a configuration mistake. Its text must not reach the error or
 * the trajectory, which are what people log and share.
 */

import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import { create_engine } from '../../create_engine.js'
import type { ProviderInit, TrajectoryLogger } from '../../types.js'

const WRAPPED = 'sk-first-half\nsecond-half'

const SIGV4: ProviderInit = {
  region: 'us-east-1',
  access_key_id: 'id',
  secret_access_key: 'secret',
  session_token: WRAPPED,
}

describe.each<[string, string, string, ProviderInit]>([
  ['an api_key', 'anthropic', 'native', { api_key: WRAPPED }],
  ['an api_key', 'anthropic', 'ai_sdk', { api_key: WRAPPED }],
  ['an api_key', 'openrouter', 'native', { api_key: WRAPPED }],
  ['an api_key', 'openrouter', 'ai_sdk', { api_key: WRAPPED }],
  ['an api_key', 'openai', 'native', { api_key: WRAPPED }],
  ['an api_key', 'openai', 'ai_sdk', { api_key: WRAPPED }],
  ['an api_key', 'google', 'ai_sdk', { api_key: WRAPPED }],
  ['an api_key', 'bedrock', 'ai_sdk', { api_key: WRAPPED, region: 'us-east-1' }],
  ['a session_token', 'bedrock', 'ai_sdk', SIGV4],
])('%s with a line break inside it, for %s on %s', (_field, provider, transport, init) => {
  it('is in neither the error nor the trajectory', async () => {
    const events: unknown[] = []
    const trajectory: TrajectoryLogger = {
      record: (event) => events.push(event),
      start_span: (name, meta) => {
        events.push({ name, meta })
        return name
      },
      end_span: (id, meta) => events.push({ id, meta }),
    }
    let thrown: unknown
    try {
      // The header is refused before anything connects, so nothing is sent,
      // and the discard port answers nobody if that ever changes.
      const engine = create_engine({
        providers: { [provider]: { ...init, transport, base_url: 'http://127.0.0.1:9/v1' } },
      })
      await engine.generate({
        model: `${provider}:m`,
        prompt: 'hi',
        trajectory,
        retry: { max_attempts: 2, initial_delay_ms: 0, max_delay_ms: 0, retry_on: ['network'] },
      })
    } catch (err: unknown) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(Error)
    const seen = inspect({ thrown, events }, { depth: 10 })
    expect(seen).not.toContain('first-half')
    expect(seen).not.toContain('second-half')
  })
})
