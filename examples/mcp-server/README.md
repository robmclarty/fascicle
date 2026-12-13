# mcp-server

A small [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server
that talks over stdio, a client that checks it, and a second server that
publishes a Fascicle flow as an MCP tool.

![Terminal output of the smoke client](./screenshot.png)

## What It Teaches

An MCP server is a program that a host such as Claude Code or Claude Desktop
starts and talks to over standard input and output, calling the tools that it
lists. This example has three files, and only one of them imports Fascicle:

- `src/server.ts` is a plain MCP server, built with the official SDK alone.
  It registers three tools and one resource template on an `McpServer`.
- `src/client.ts` starts that server as a child process, lists its tools,
  calls each one, reads the greeting, and exits non-zero if any answer is
  wrong.
- `src/serve.ts` is the Fascicle part. `serve_flow` from `fascicle/mcp`
  registers a composed flow as a tool named `headline`. Each call runs the
  flow, a cancellation from the host aborts it, and a flow that throws comes
  back as a tool result marked `isError` rather than a protocol error.

Use this when you want other programs, or another agent, to call something
that you built, through a protocol that they already speak.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model.

## What It Exposes

`src/server.ts` registers these:

| Surface             | Kind     | Behavior                                         |
| ------------------- | -------- | ------------------------------------------------ |
| `add`               | tool     | Adds two numbers and returns the sum.            |
| `reverse_text`      | tool     | Returns the input string reversed.               |
| `word_count`        | tool     | Returns `{ words, chars }` for the input string. |
| `greeting://{name}` | resource | Returns `Hello, {name}!`.                        |

`src/serve.ts` registers one tool, `headline`, which takes `{ topic }`.

## Flow

The flow that `src/serve.ts` serves as the `headline` tool:

```text
sequence      turn a topic into a headline
├─ normalize  trim and lowercase the topic
└─ format     wrap it as "Breaking: <topic> changes everything"
```

## How to Run

```bash
# Run the plain server over stdio, the way an MCP host would start it.
pnpm --filter @repo/example-mcp-server start

# Run the server that serves the headline flow.
pnpm --filter @repo/example-mcp-server serve

# Start the plain server, call every tool and the resource, check the answers.
pnpm --filter @repo/example-mcp-server smoke
```

The first two wait silently for a host to talk to them on stdin, so press
Ctrl-C to stop them. The smoke client checks `src/server.ts` only, not the
`headline` tool.

## What You'll See

The smoke client prints one `ok` line per check (the tool list, `add`,
`reverse_text`, `word_count`, and the greeting) and then `all checks passed`.

## Wire into Claude Code

Add a server entry to `.mcp.json` at the repo root:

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

Use `serve` in place of `start` to give Claude Code the `headline` tool
instead.

## Read Next

- [docs/mcp.md](../../docs/mcp.md#serving-a-flow) covers `serve_flow`, and
  the rest of the page covers calling tools on other servers with
  `mcp_client`.
- [docs/protocols.md](../../docs/protocols.md) compares MCP with ACP and A2A.
- [Lesson 14, Give the Model Hands](../../docs/learn/14-give-the-model-hands.md)
  connects a model to the tools on an MCP server.
