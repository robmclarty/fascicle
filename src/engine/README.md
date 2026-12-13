# engine

The AI engine layer for Fascicle. It holds `create_engine`, `generate()`, the
tool loop, retries, cost tracking, and the routing that sends each call to a
provider.

Each provider lives under `providers/` as an adapter, and an adapter is one of
three kinds. An `ai_sdk` adapter goes through Vercel's AI SDK (`ai_sdk/` and
one file per provider, like `anthropic.ts` or `google.ts`). A `native` adapter
sends plain HTTP with no SDK in the path (`anthropic_native.ts`,
`ollama_native.ts`, and `openai_compatible_native.ts`, which serves `openai`,
`openrouter`, and `lmstudio`). The `external` kind hands the whole call to
another agent, and `claude_cli/` is the one built in, which runs the Claude
Code CLI as a child process. `providers/registry.ts` maps each built-in
provider name to its factory. `create_engine` looks a name up in the engine's
`custom_providers` first, and a custom adapter may not reuse a built-in name. The first two kinds run through the tool loop in
`tool_loop.ts`, and an external adapter runs its own.

The engine imports only types from `core`, and nothing outside `providers/`
imports an npm package. See [docs/providers.md](../../docs/providers.md) and
[docs/concepts.md](../../docs/concepts.md) for how the engine looks from the
outside.
