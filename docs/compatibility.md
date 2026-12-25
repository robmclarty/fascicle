# Compatibility

The compatibility check compares every export with the lists below. When you
add an export, put its name under one stability level here. Run `pnpm build`
and then `pnpm compatibility --write` to sort the lists and refresh the table
from the provider registry.

## Provider Capabilities

These are the features the adapter declares. Individual models vary. A
declaration alone leaves live support unverified. See the
[release checks](./reliability.md#know-which-providers-have-been-tried)
for the evidence to collect before changing a default.

| Provider | Transport | Default | Declared features |
| --- | --- | --- | --- |
| `anthropic` | `native` | yes | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning`, `structured_output` |
| `anthropic` | `ai_sdk` | no | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning` |
| `openai` | `ai_sdk` | yes | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning` |
| `openai` | `native` | no | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning`, `structured_output` |
| `google` | `ai_sdk` | yes | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning` |
| `ollama` | `native` | yes | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning`, `structured_output` |
| `ollama` | `ai_sdk` | no | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning`, `structured_output` |
| `lmstudio` | `native` | yes | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning`, `structured_output` |
| `lmstudio` | `ai_sdk` | no | `text`, `tools`, `schema`, `streaming`, `image_input`, `structured_output` |
| `openrouter` | `native` | yes | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning`, `structured_output` |
| `openrouter` | `ai_sdk` | no | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning` |
| `bedrock` | `ai_sdk` | yes | `text`, `tools`, `schema`, `streaming`, `image_input`, `reasoning` |
| `claude_cli` | `external` | yes | `text`, `tools`, `schema`, `streaming`, `reasoning` |

## Stability Levels

Pin an exact version until Fascicle reaches 1.0. From 1.0 on, the following
rules apply to each name, including the types you import with it.

- **Stable.** If we replace an API we'll publish a migration guide and keep
  the old API for at least one minor release after we deprecate it. Only a
  major release can remove it or break a supported use.
- **Stabilizing.** A breaking change needs a compatibility test and a migration
  note. Check the notes before you upgrade a store or change providers.
- **Experimental.** A minor release can change the contract. We'll describe
  the change in the changelog.

## `fascicle`

### Stable

`AnyStep`, `BranchConfig`, `CleanupFn`, `DescribeOptions`, `DiagramOptions`, `FallbackOptions`, `FallbackOutcome`, `FallbackProjection`, `FlowNode`, `FlowValue`, `LoopConfig`, `LoopGuardPredicate`, `LoopGuardResult`, `LoopOutcome`, `MapConfig`, `MapSettleConfig`, `ParallelOptions`, `PipeOptions`, `RetryConfig`, `RetryOutcome`, `RetryProjection`, `RunContext`, `RunOptions`, `RunOutcome`, `SequenceOptions`, `Settled`, `SettledError`, `Step`, `StepFn`, `StepInput`, `StepKind`, `StepMetadata`, `StepOptions`, `StepOutput`, `StreamingRunHandle`, `TimeoutOptions`, `aborted_error`, `branch`, `describe`, `describe_cycle_error`, `fallback`, `is_step`, `is_step_kind`, `loop`, `map`, `parallel`, `pipe`, `retry`, `run`, `sequence`, `step`, `timeout`, `timeout_error`

### Stabilizing

`AiSdkProviderAdapter`, `AiSdkTelemetrySettings`, `AnySchema`, `AssistantContentPart`, `BedrockCredentialProvider`, `BedrockCredentials`, `CacheSetting`, `CaptureLevel`, `CapturePayload`, `CapturedSettings`, `CapturedTool`, `CapturedTurn`, `Chain`, `ChainOpen`, `ChainStepOptions`, `CheckpointConfig`, `CheckpointEvent`, `CheckpointStatus`, `CheckpointStore`, `ClaudeCliErrorReason`, `ClaudeCliProviderReported`, `ComposeConfig`, `CostBreakdown`, `CustomTrajectoryEvent`, `DurableConfig`, `DurableOutcome`, `DurableRunOptions`, `DurableRunState`, `DurableRuns`, `DurableStore`, `EffortLevel`, `EffortTranslation`, `EmitEvent`, `Engine`, `EngineConfig`, `EngineDefaults`, `ExternalAgentAdapter`, `FinishReason`, `GateConfig`, `GenerateOptions`, `GenerateResult`, `GenerateTiming`, `MapItemFailedEvent`, `Message`, `ModelCallConfig`, `ModelCallInput`, `NativeProviderAdapter`, `ParsedTrajectoryEvent`, `PrepareStepContext`, `PrepareStepHook`, `PrepareStepResult`, `Pricing`, `PricingTable`, `ProviderAdapter`, `ProviderCapability`, `ProviderConfigMap`, `ProviderFactory`, `ProviderInit`, `ProviderOptions`, `ProviderTransport`, `RawProviderUsage`, `ReplayHint`, `ResolvedModel`, `RetryFailureKind`, `RetryPolicy`, `RunEndEvent`, `RunEndStatus`, `STEP_KINDS`, `SchemaIssue`, `ScopeOptions`, `ScopedCheckpointStore`, `SpanEndEvent`, `SpanStartEvent`, `StashOptions`, `StepRecord`, `StepReplayedEvent`, `StepTiming`, `StreamChunk`, `SuspendConfig`, `Throughput`, `Tool`, `ToolApprovalHandler`, `ToolApprovalRequest`, `ToolCallRecord`, `ToolExecContext`, `ToolSchema`, `TrajectoryEvent`, `TrajectoryLogger`, `TrajectoryParseResult`, `TruncatedTurnPolicy`, `TurnRequest`, `TurnResult`, `UsageTotals`, `UseOptions`, `UserContentPart`, `Versioned`, `assert_valid_step_id`, `captured_turns`, `chain`, `checkpoint`, `claude_cli_error`, `claude_cli_reported`, `compose`, `create_engine`, `default_normalize_usage`, `define_tool`, `duplicate_suspend_id_error`, `durable`, `engine_config_error`, `engine_disposed_error`, `error_path`, `flow_changed_error`, `flow_schema`, `forward_standard_env`, `gate`, `gate_result_error`, `incomplete_generation_error`, `is_checkpoint_event`, `is_custom_trajectory_event`, `is_emit_event`, `is_map_item_failed_event`, `is_run_end_event`, `is_span_end_event`, `is_span_start_event`, `is_step_replayed_event`, `is_valid_step_id`, `model_call`, `model_required_error`, `model_step`, `on_chunk_error`, `parse_trajectory_event`, `provider_auth_error`, `provider_capability_error`, `provider_error`, `provider_not_configured_error`, `provider_required_error`, `rate_limit_error`, `replay_turn`, `resolve_display_name`, `resume_validation_error`, `run_not_found_error`, `same_input_as`, `schema_validation_error`, `scope`, `stash`, `suggest_step_id`, `suspend`, `suspended_error`, `throughput`, `tool_approval_denied_error`, `tool_error`, `turn_timeout_error`, `use`

### Experimental

`AdversarialBuildInput`, `AdversarialConfig`, `AdversarialCritiqueResult`, `AdversarialResult`, `BenchCase`, `BenchOptions`, `BenchReport`, `BenchSummary`, `BracketRecord`, `Candidate`, `CaseResult`, `ConsensusConfig`, `ConsensusResult`, `EnsembleConfig`, `EnsembleResult`, `EnsembleStepConfig`, `EnsembleStepResult`, `HistoryEntry`, `ImproveBudget`, `ImproveConfig`, `ImproveResult`, `ImproveRoundInput`, `Improvement`, `Judge`, `JudgeArgs`, `JudgeLlmConfig`, `JudgeWithFn`, `LearnConfig`, `LearnInput`, `LearnResult`, `Lesson`, `OpenAICompatibleConfig`, `PerCaseDelta`, `RegressionCompareOptions`, `RegressionDelta`, `RegressionReport`, `Score`, `ScoredCandidate`, `TournamentConfig`, `TournamentResult`, `TrajectorySource`, `adversarial`, `bench`, `bench_suspend_error`, `consensus`, `ensemble`, `ensemble_step`, `improve`, `judge_equals`, `judge_llm`, `judge_with`, `learn`, `normalize_score`, `openai_compatible`, `read_baseline`, `regression_compare`, `tournament`, `write_baseline`

## `fascicle/a2a`

### Experimental

`A2aAgent`, `A2aAgentConfig`, `A2aCard`, `A2aErrorDetail`, `A2aFile`, `A2aHistoryEntry`, `A2aMapperOptions`, `A2aMapperState`, `A2aReplay`, `A2aRequest`, `A2aResult`, `A2aResumeOptions`, `A2aServer`, `A2aSkill`, `A2aStepConfig`, `A2aStreamRoute`, `A2aTurn`, `A2aUser`, `ServeA2aConfig`, `SqliteTaskStoreConfig`, `a2a_agent`, `a2a_error`, `a2a_sdk_missing_error`, `a2a_step`, `create_a2a_mapper_state`, `end_task_events`, `failure_message`, `serve_a2a`, `sqlite_task_store`, `to_task_events`

## `fascicle/acp`

### Experimental

`AcpAuth`, `AcpEffort`, `AcpFullSessionStore`, `AcpHistoryEntry`, `AcpMapperOptions`, `AcpMapperState`, `AcpMode`, `AcpModel`, `AcpSession`, `AcpSessionStore`, `AcpSessionSummary`, `AcpSessionUsage`, `AcpStoredSession`, `AcpStreamRoute`, `AcpTurn`, `ApiKeyLogin`, `ApiKeyLoginConfig`, `FilesystemSessionStoreConfig`, `LoginTerminal`, `ServeAcpConfig`, `WorkspaceToolsOptions`, `acp_agent`, `acp_sdk_missing_error`, `acp_send`, `acp_stop`, `api_key_login`, `checkpoint_session_store`, `create_acp_mapper_state`, `filesystem_session_store`, `serve_acp`, `to_session_updates`, `workspace_tools`

## `fascicle/adapters`

### Stabilizing

`FilesystemLoggerConfig`, `FilesystemScopedStore`, `FilesystemStore`, `FilesystemStoreConfig`, `HttpLoggerConfig`, `HttpLoggerFetch`, `MemoryScopedStore`, `MemoryStore`, `MemoryStoreOptions`, `ObjectClient`, `ObjectPutCondition`, `ObjectScopedStore`, `ObjectStore`, `ObjectStoreConfig`, `SqliteScopedStore`, `SqliteStore`, `SqliteStoreConfig`, `StderrLoggerOptions`, `filesystem_logger`, `filesystem_store`, `http_logger`, `memory_store`, `noop_logger`, `object_store`, `sqlite_store`, `stderr_logger`, `tee_logger`

## `fascicle/agents`

### Experimental

`AgentBuiltPrompt`, `DefineAgentConfig`, `define_agent`

## `fascicle/mcp`

### Experimental

`McpAdvertisedTool`, `McpApprovalPolicy`, `McpClientConfig`, `McpClientHandle`, `McpClientOptions`, `McpElicitation`, `McpExistingClientConfig`, `McpFetch`, `McpReconnectionOptions`, `McpResource`, `McpResourceContent`, `McpResourceTemplate`, `McpResources`, `McpSamplingConfig`, `McpSamplingRequest`, `McpStdioConfig`, `McpStreamableHttpConfig`, `ServeFlowConfig`, `json_schema_to_standard`, `mcp_auth_required_error`, `mcp_client`, `mcp_error`, `mcp_sdk_missing_error`, `serve_flow`

## `fascicle/otel`

### Experimental

`OtelMetricsOptions`, `OtelTrajectoryLoggerOptions`, `create_otel_trajectory_logger`

## `fascicle/stdio`

### Experimental

`RunStdioOptions`, `StdioFailure`, `StdioIo`, `StdioOutcome`, `execute_stdio`, `run_stdio`

## `fascicle/testing`

### Stabilizing

`CaptureEngine`, `CaptureEngineOptions`, `LoopCall`, `LoopEngine`, `LoopEngineOptions`, `LoopTurn`, `ScriptEngineOptions`, `ScriptResponse`, `StoreConformanceFailure`, `StoreConformanceOptions`, `StoreConformanceReport`, `StubContent`, `StubContentFn`, `StubEngineOptions`, `StubResponse`, `assert_prefix_stable`, `checkpoint_store_conformance`, `engine_from_generate`, `make_capture_engine`, `make_loop_engine`, `make_script_engine`, `make_stub_engine`, `text_of`

## `fascicle/ui`

### Experimental

`RunStreamLike`, `ToUiStreamOptions`, `UiMapperState`, `close_open_blocks`, `create_ui_mapper_state`, `pipe_ui_message_stream_to_response`, `to_ui_message_chunks`, `to_ui_message_response`

## `fascicle/viewer`

### Experimental

`BroadcastEvent`, `Broadcaster`, `BroadcasterConfig`, `ServerConfig`, `StartViewerOptions`, `Subscriber`, `Tail`, `TailConfig`, `ViewerHandle`, `ViewerHandler`, `ViewerHandlerConfig`, `ViewerServer`, `create_broadcaster`, `create_viewer_handler`, `run_viewer_cli`, `start_server`, `start_tail`, `start_viewer`

## `fascicle/web`

### Experimental

`BraveSearchConfig`, `SearxngSearchConfig`, `WebSearch`, `WebSearchContext`, `WebSearchRequest`, `WebSearchResult`, `WebToolsOptions`, `brave_search`, `searxng_search`, `web_tools`
