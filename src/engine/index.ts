/**
 * Public entry point for engine.
 *
 * Exposes `create_engine(config)` and `define_tool(spec)`, and re-exports
 * every public type and typed error, plus the provider-authoring surface
 * (`ProviderFactory`, the adapter union, the neutral turn types
 * `TurnRequest`/`TurnResult`, and `default_normalize_usage`) for
 * `custom_providers`, `openai_compatible` for a Chat Completions server under
 * its own name, `claude_cli_reported` for reading the claude CLI's
 * `provider_reported` entry, and `captured_turns`/`replay_turn` for reading
 * and resending captured turns. Built-in adapters and internal orchestration
 * helpers are not re-exported.
 */

export { create_engine } from './create_engine.js'
export { define_tool } from './define_tool.js'

export type {
  AiSdkTelemetrySettings,
  AssistantContentPart,
  BedrockCredentialProvider,
  BedrockCredentials,
  CacheSetting,
  CaptureLevel,
  CapturePayload,
  CostBreakdown,
  EffortLevel,
  Engine,
  EngineConfig,
  EngineDefaults,
  FinishReason,
  GenerateOptions,
  GenerateResult,
  GenerateTiming,
  Message,
  PrepareStepContext,
  PrepareStepHook,
  PrepareStepResult,
  Pricing,
  PricingTable,
  ProviderConfigMap,
  ProviderInit,
  ProviderOptions,
  ResolvedModel,
  RetryFailureKind,
  RetryPolicy,
  StepRecord,
  StepTiming,
  StreamChunk,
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
} from './types.js'

export type {
  AiSdkProviderAdapter,
  EffortTranslation,
  ExternalAgentAdapter,
  NativeProviderAdapter,
  ProviderAdapter,
  ProviderCapability,
  ProviderFactory,
  ProviderTransport,
  RawProviderUsage,
} from './providers/types.js'

export { default_normalize_usage } from './providers/types.js'

export { openai_compatible } from './providers/openai_compatible.js'
export type { OpenAICompatibleConfig } from './providers/openai_compatible.js'

export { throughput } from './throughput.js'
export type { Throughput } from './throughput.js'

export { captured_turns, replay_turn } from './replay.js'
export type { CapturedSettings, CapturedTool, CapturedTurn } from './replay.js'

export type {
  AgentDef,
  AuthMode,
  ClaudeCliCallOptions,
  ClaudeCliProviderConfig,
  ClaudeCliProviderReported,
  SandboxProviderConfig,
  ToolBridgeMode,
} from './providers/claude_cli/types.js'

export { claude_cli_reported } from './providers/claude_cli/reported.js'

export {
  aborted_error,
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
} from './errors.js'

export type { ClaudeCliErrorReason } from './errors.js'
