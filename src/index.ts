/**
 * Umbrella entry point for Fascicle.
 *
 * Re-exports the full public surface of `core` (composition layer) and
 * `composites` (built-in composites), plus `engine` (AI engine layer) and the
 * `ToolSchema` type from `schema`, so downstream apps can install a single
 * package.
 *
 * `aborted_error` lives in core and is re-exported by engine, so both
 * layers surface the same class.
 *
 * `model_call` is the sole sanctioned bridge between the two layers; it is
 * the only file under `src/` that imports values from both core and engine
 * (enforced by `rules/model-call-is-sole-bridge.yml`).
 */

export * from '#core'
export * from '#composites'

export { create_engine, define_tool } from '#engine'

export {
  claude_cli_error,
  engine_config_error,
  engine_disposed_error,
  incomplete_generation_error,
  model_required_error,
  on_chunk_error,
  provider_auth_error,
  provider_capability_error,
  provider_error,
  provider_not_configured_error,
  provider_required_error,
  rate_limit_error,
  schema_validation_error,
  tool_approval_denied_error,
  tool_error,
  turn_timeout_error,
} from '#engine'

export type {
  AiSdkProviderAdapter,
  AiSdkTelemetrySettings,
  AssistantContentPart,
  BedrockCredentialProvider,
  BedrockCredentials,
  CacheSetting,
  CaptureLevel,
  CapturePayload,
  CapturedSettings,
  CapturedTool,
  CapturedTurn,
  ClaudeCliErrorReason,
  ClaudeCliProviderReported,
  CostBreakdown,
  EffortLevel,
  EffortTranslation,
  Engine,
  EngineConfig,
  EngineDefaults,
  ExternalAgentAdapter,
  FinishReason,
  GenerateOptions,
  GenerateResult,
  GenerateTiming,
  Message,
  NativeProviderAdapter,
  OpenAICompatibleConfig,
  PrepareStepContext,
  PrepareStepHook,
  PrepareStepResult,
  Pricing,
  PricingTable,
  ProviderAdapter,
  ProviderCapability,
  ProviderConfigMap,
  ProviderFactory,
  ProviderInit,
  ProviderOptions,
  ProviderTransport,
  RawProviderUsage,
  ResolvedModel,
  RetryFailureKind,
  RetryPolicy,
  StepRecord,
  StepTiming,
  StreamChunk,
  Throughput,
  Tool,
  ToolApprovalHandler,
  ToolApprovalRequest,
  ToolCallRecord,
  ToolExecContext,
  TruncatedTurnPolicy,
  TurnRequest,
  TurnResult,
  UsageTotals,
  UserContentPart,
} from '#engine'

export {
  captured_turns,
  claude_cli_reported,
  default_normalize_usage,
  openai_compatible,
  replay_turn,
  throughput,
} from '#engine'

export { model_call, model_step } from './model_call.js'
export type { ModelCallConfig, ModelCallInput } from './model_call.js'

// `ModelCallConfig.schema`, `GenerateOptions.schema`, and `Tool.input_schema`
// all name it, so the type must be nameable from the umbrella too.
export type { ToolSchema } from '#schema'

export { forward_standard_env } from './forward_standard_env.js'
