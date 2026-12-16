import { engine_config_error } from './errors.js'
import type { EngineDefaults, RetryPolicy } from './types.js'

const MAX_TIMER = 2_147_483_647

/** Check an engine count, or a duration that Node can schedule in one timer. */
export function check_limit(
  name: string,
  value: number | undefined,
  minimum: 0 | 1,
  maximum = Number.MAX_SAFE_INTEGER,
): void {
  if (value === undefined) return
  if (!Number.isSafeInteger(value) || value > maximum) {
    throw new engine_config_error(
      `${name} must be an integer from ${minimum} through ${maximum}, got ${String(value)}`,
    )
  }
  if (value < minimum) {
    const bound = name.endsWith('turn_timeout_ms') ? '> 0' : `>= ${minimum}`
    throw new engine_config_error(`${name} must be ${bound}, got ${String(value)}`)
  }
}

/** A retry counts its first attempt and can wait zero milliseconds. */
export function check_retry(name: string, retry: RetryPolicy | undefined): void {
  if (retry === undefined) return
  check_limit(`${name}.max_attempts`, retry.max_attempts, 1)
  check_limit(`${name}.initial_delay_ms`, retry.initial_delay_ms, 0, MAX_TIMER)
  check_limit(`${name}.max_delay_ms`, retry.max_delay_ms, 0, MAX_TIMER)
}

/** Defaults and individual calls accept the same bounds. */
export function check_limits(options: Pick<EngineDefaults,
  'max_steps' | 'max_tool_calls_per_step' | 'schema_repair_attempts' |
  'tool_call_repair_attempts' | 'turn_timeout_ms'
>, prefix = ''): void {
  check_limit(`${prefix}max_steps`, options.max_steps, 1)
  check_limit(`${prefix}max_tool_calls_per_step`, options.max_tool_calls_per_step, 1)
  check_limit(`${prefix}schema_repair_attempts`, options.schema_repair_attempts, 0)
  check_limit(`${prefix}tool_call_repair_attempts`, options.tool_call_repair_attempts, 0)
  check_limit(`${prefix}turn_timeout_ms`, options.turn_timeout_ms, 1, MAX_TIMER)
}
