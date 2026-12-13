# ACP, MCP, and A2A

Three open protocols let a Fascicle flow talk to programs that somebody else wrote. They sound alike, and each one solves a different problem. A protocol here is just an agreed shape for the messages that two programs send each other, so either side can be written in any language or framework.

![A house with three ways in](./images/three-doors.svg)

*Each protocol is a different way into your flow, and they differ in who knocks first and how long the visit lasts.*

- **ACP** (the [Agent Client Protocol](https://agentclientprotocol.com)) lets an editor run your program as its AI assistant, the way Zed runs Claude Code.
- **MCP** (the [Model Context Protocol](https://modelcontextprotocol.io)) lets an agent call tools and read data that another program offers.
- **A2A** ([Agent2Agent](https://a2a-protocol.org)) lets one agent hand a task to another agent over the network and come back for the result.

## Side by Side

| | ACP | MCP | A2A |
| --- | --- | --- | --- |
| Who calls whom | an editor calls your agent, and your agent asks the editor before it acts | an agent calls a tool server | one agent hands a task to another agent |
| Transport | JSON-RPC over the stdin and stdout of a process that the editor launches | stdio for a local server, Streamable HTTP for a remote one | JSON-RPC over HTTP, with a card at `/.well-known/agent-card.json` that says what the agent does |
| How long it lasts | a session lasts as long as the editor's thread, and past a restart with a `session_store` | a connection lasts until you close the client, and each tool call is one request and one answer | a task lasts until it finishes, and it's a durable run, so it can outlive the process that took it |
| Fascicle entry point | `serve_acp` (and `acp_agent`) from `fascicle/acp` | `mcp_client` to use a server's tools, and `serve_flow` to offer a flow as a tool, from `fascicle/mcp` | `serve_a2a` (and `a2a_agent`) to serve a flow, and `a2a_step` to call a remote agent, from `fascicle/a2a` |
| Optional peer to install | `@agentclientprotocol/sdk` (`^1.8.0 \|\| ^2.0.0`) and `zod` (`^4.2.0`) | `@modelcontextprotocol/sdk` (`^1.29.0`) | `@a2a-js/sdk` (`^1.3.0`) |
| Guide | [Serving a Flow over ACP](./acp.md) | [Model Context Protocol](./mcp.md) | [Serving a Flow over A2A](./a2a.md) |

## Which One Should I Use?

| You want | Use |
| --- | --- |
| a person to chat with your flow inside their editor | ACP |
| your flow's model to call tools that an MCP server already offers | MCP, through `mcp_client` |
| another agent to call your flow as one of its tools | MCP, through `serve_flow` |
| another agent, on any framework, to hand your flow a job that may take a while or stop to ask a question | A2A, through `serve_a2a` |
| your flow to hand part of its work to a remote A2A agent | A2A, through `a2a_step` |

The three combine. An ACP agent can set `mcp_servers: true` and hand its model the tools of the MCP servers that the editor sends (see [MCP Servers](./acp-coding.md#mcp-servers)), and a flow that `serve_a2a` serves can call other agents with `a2a_step`.

Each peer is optional, so you install only the SDK for the protocol that you use. Without it, the module fails with an error (`acp_sdk_missing_error`, `mcp_sdk_missing_error`, or `a2a_sdk_missing_error`) that names the install.
