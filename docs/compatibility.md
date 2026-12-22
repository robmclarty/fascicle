# Compatibility

This inventory comes from the built declarations and the provider registry.
Run `pnpm build` and then `pnpm compatibility --write` to update it. Review
the classification of each new export before committing the change.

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

These levels are proposed for 1.0. Pin an exact version while Fascicle is
pre-1.0. A stable export gets a migration guide and at least one minor
release of deprecation before removal in a major release. Stabilizing
exports need compatibility tests and migration notes for breaking changes.
Experimental exports can change in a minor release with a changelog entry.

## `fascicle`

### Stable

`RunContext`, `RunOptions`, `Step`, `StepFn`, `StepInput`, `StepOutput`, `branch`, `describe`, `fallback`, `loop`, `map`, `parallel`, `pipe`, `retry`, `run`, `sequence`, `step`, `timeout`

### Stabilizing

`AiSdkProviderAdapter`, `AiSdkTelemetrySettings`, `AnySchema`, `AnyStep`, `AssistantContentPart`, `BedrockCredentialProvider`, `BedrockCredentials`, `BracketRecord`, `BranchConfig`, `CacheSetting`, `Candidate`, `CaptureLevel`, `CapturePayload`, `CapturedSettings`, `CapturedTool`, `CapturedTurn`, `CaseResult`, `Chain`, `ChainOpen`, `ChainStepOptions`, `CheckpointConfig`, `CheckpointEvent`, `CheckpointStatus`, `CheckpointStore`, `ClaudeCliErrorReason`, `ClaudeCliProviderReported`, `CleanupFn`, `ComposeConfig`, `CostBreakdown`, `CustomTrajectoryEvent`, `DescribeOptions`, `DiagramOptions`, `DurableConfig`, `DurableOutcome`, `DurableRunOptions`, `DurableRunState`, `DurableRuns`, `DurableStore`, `EffortLevel`, `EffortTranslation`, `EmitEvent`, `Engine`, `EngineConfig`, `EngineDefaults`, `ExternalAgentAdapter`, `FallbackOptions`, `FallbackOutcome`, `FallbackProjection`, `FinishReason`, `FlowNode`, `FlowValue`, `GateConfig`, `GenerateOptions`, `GenerateResult`, `GenerateTiming`, `HistoryEntry`, `Judge`, `JudgeArgs`, `JudgeLlmConfig`, `JudgeWithFn`, `Lesson`, `LoopConfig`, `LoopGuardPredicate`, `LoopGuardResult`, `LoopOutcome`, `MapConfig`, `MapItemFailedEvent`, `MapSettleConfig`, `Message`, `ModelCallConfig`, `ModelCallInput`, `NativeProviderAdapter`, `ParallelOptions`, `ParsedTrajectoryEvent`, `PerCaseDelta`, `PipeOptions`, `PrepareStepContext`, `PrepareStepHook`, `PrepareStepResult`, `Pricing`, `PricingTable`, `ProviderAdapter`, `ProviderCapability`, `ProviderConfigMap`, `ProviderFactory`, `ProviderInit`, `ProviderOptions`, `ProviderTransport`, `RawProviderUsage`, `ReplayHint`, `ResolvedModel`, `RetryConfig`, `RetryFailureKind`, `RetryOutcome`, `RetryPolicy`, `RetryProjection`, `RunEndEvent`, `RunEndStatus`, `RunOutcome`, `STEP_KINDS`, `SchemaIssue`, `ScopeOptions`, `ScopedCheckpointStore`, `Score`, `ScoredCandidate`, `SequenceOptions`, `Settled`, `SettledError`, `SpanEndEvent`, `SpanStartEvent`, `StashOptions`, `StepKind`, `StepMetadata`, `StepOptions`, `StepRecord`, `StepReplayedEvent`, `StepTiming`, `StreamChunk`, `StreamingRunHandle`, `SuspendConfig`, `Throughput`, `TimeoutOptions`, `Tool`, `ToolApprovalHandler`, `ToolApprovalRequest`, `ToolCallRecord`, `ToolExecContext`, `ToolSchema`, `TrajectoryEvent`, `TrajectoryLogger`, `TrajectoryParseResult`, `TrajectorySource`, `TruncatedTurnPolicy`, `TurnRequest`, `TurnResult`, `UsageTotals`, `UseOptions`, `UserContentPart`, `Versioned`, `aborted_error`, `assert_valid_step_id`, `captured_turns`, `chain`, `checkpoint`, `claude_cli_error`, `claude_cli_reported`, `compose`, `create_engine`, `default_normalize_usage`, `define_tool`, `describe_cycle_error`, `duplicate_suspend_id_error`, `durable`, `engine_config_error`, `engine_disposed_error`, `error_path`, `flow_changed_error`, `flow_schema`, `forward_standard_env`, `gate`, `gate_result_error`, `incomplete_generation_error`, `is_checkpoint_event`, `is_custom_trajectory_event`, `is_emit_event`, `is_map_item_failed_event`, `is_run_end_event`, `is_span_end_event`, `is_span_start_event`, `is_step`, `is_step_kind`, `is_step_replayed_event`, `is_valid_step_id`, `judge_equals`, `judge_llm`, `judge_with`, `model_call`, `model_required_error`, `model_step`, `normalize_score`, `on_chunk_error`, `parse_trajectory_event`, `provider_auth_error`, `provider_capability_error`, `provider_error`, `provider_not_configured_error`, `provider_required_error`, `rate_limit_error`, `read_baseline`, `replay_turn`, `resolve_display_name`, `resume_validation_error`, `run_not_found_error`, `same_input_as`, `schema_validation_error`, `scope`, `stash`, `suggest_step_id`, `suspend`, `suspended_error`, `throughput`, `timeout_error`, `tool_approval_denied_error`, `tool_error`, `turn_timeout_error`, `use`, `write_baseline`

### Experimental

`AdversarialBuildInput`, `AdversarialConfig`, `AdversarialCritiqueResult`, `AdversarialResult`, `BenchCase`, `BenchOptions`, `BenchReport`, `BenchSummary`, `ConsensusConfig`, `ConsensusResult`, `EnsembleConfig`, `EnsembleResult`, `EnsembleStepConfig`, `EnsembleStepResult`, `ImproveBudget`, `ImproveConfig`, `ImproveResult`, `ImproveRoundInput`, `Improvement`, `LearnConfig`, `LearnInput`, `LearnResult`, `RegressionCompareOptions`, `RegressionDelta`, `RegressionReport`, `TournamentConfig`, `TournamentResult`, `adversarial`, `bench`, `bench_suspend_error`, `consensus`, `ensemble`, `ensemble_step`, `improve`, `learn`, `regression_compare`, `tournament`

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
