# mcp-server

**What it teaches:** how to build a [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server over stdio (the server reads and writes standard input and output), and how to serve a Fascicle flow as one of its tools.

**Use this when** you want a tool server that Claude Code, Claude Desktop, or another MCP host can call.

![Terminal output of the smoke client](./screenshot.png)

## What You Need

Nothing. It needs no API key, no Docker, and no Ollama. The server and the client stand alone without importing Fascicle. The one Fascicle file is `src/serve.ts`, which serves a composed flow as a tool (see [Flow](#flow)).

## What It Exposes

Three tools and one resource template, registered on an `McpServer`:

| Surface              | Kind     | Behavior                                         |
| -------------------- | -------- | ------------------------------------------------ |
| `add`                | tool     | Adds two numbers and returns the sum.            |
| `reverse_text`       | tool     | Returns the input string reversed.               |
| `word_count`         | tool     | Returns `{ words, chars }` for the input string. |
| `greeting://{name}`  | resource | A personalized `Hello, {name}!` greeting.        |

## Flow

The flow that `src/serve.ts` serves is a sequence that turns a topic into a headline.

```text
sequence      turn a topic into a punchy headline
├─ normalize  trim and lowercase the topic
└─ format     wrap the topic in a breaking-news headline
```

[`src/serve.ts`](./src/serve.ts) serves this flow as the `headline` tool through `serve_flow`.

## Run

```bash
# Serve over stdio (for an MCP host like Claude Code or Claude Desktop).
pnpm --filter @repo/example-mcp-server start

# Serve the headline flow as a tool.
pnpm --filter @repo/example-mcp-server serve

# Smoke test: spawn the server, list tools, call each one, assert results.
pnpm --filter @repo/example-mcp-server smoke
```

The smoke client checks every tool and the greeting resource against expected values, and it exits non-zero if any check fails.

## Wire into Claude Code

Add this to `.mcp.json` at the repo root:

```json
{
  "mcpServers": {
    "example": {
      "command": "pnpm",
      "args": ["--filter", "@repo/example-mcp-server", "start"]
    }
  }
}
```

## Read Next

- [MCP](../../docs/mcp.md): how Fascicle connects to and serves MCP.
- [Protocols](../../docs/protocols.md): how MCP compares with ACP and A2A.
