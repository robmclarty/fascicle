# acp-coder

A coding agent for Zed's agent panel, served over the
[Agent Client Protocol](https://agentclientprotocol.com). [main.ts](./main.ts)
gives each session one model call that holds the workspace tools from
`fascicle/acp`, so the model can read, search, and edit the files in the
folder Zed opened and run commands there. Edits and commands ask in Zed
first, as often as the session's mode says to, and
[prompts/coder.md](./prompts/coder.md) is the system prompt that tells the
model how to work.

![acp-coder session from a scripted ACP client](./screenshot.png)

The picture comes from a scripted ACP client rather than Zed, and it shows the messages that Zed's panel draws from. A thread without a key asks for the login, the terminal login saves one, and the new session offers the modes and the models. Then one prompt on Claude Haiku 5.5 edits a file and runs the tests, asking first each time.

## What It Teaches

Use this when you want to see a real coding agent in an editor: one model call that holds the workspace tools, a permission prompt before anything risky, and threads that survive a restart. It is the reference for what `serve_acp` can do once you give it file and command tools. If you only need to see a flow answer in Zed, start with [acp-agent](../acp-agent/).

## What You Need

- Zed, with a custom agent server entry (shown below).
- An OpenRouter key (`OPENROUTER_API_KEY`), or the key for the provider that you pick with `--provider` (the table in [engines.ts](../acp-agent/engines.ts) lists them). You can also leave the key out and use the agent's own login.
- pnpm and Node 24 or newer.

It answers with `anthropic/claude-sonnet-5.5` on OpenRouter unless `--model`
names another model. Each `--model` you give adds one to Zed's model picker,
and a thread starts on the first. `--provider` switches the provider through the same
switch that [acp-agent](../acp-agent/) uses, and its
[engines.ts](../acp-agent/engines.ts) lists the providers and the key that
each one reads. [docs/acp.md](../../docs/acp.md) covers what a turn carries
and where credentials come from, and [docs/acp-coding.md](../../docs/acp-coding.md) covers the workspace tools, the modes, and the permission prompts.

## Flow

```text
sequence        built for each session, since its tools and approvals belong to it,
│               and again when the user picks another model
├─ history      the earlier turns and the new prompt, as messages
└─ coder        the picked model with the workspace tools and the MCP servers'
                tools, up to 100 steps a turn
```

## What a Command Can Reach

The file tools stop at the workspace. A path outside the folder Zed opened
comes back as an error that the model reads and passes on. A command is
different, because it runs through `/bin/sh` and reaches whatever you can.
That's why Manual, the mode a session starts in, asks before every command,
and why Auto belongs in a container or a throwaway worktree.

Commands inherit the agent's environment, minus the API keys that
`engines.ts` reads. `main.ts` hands `workspace_tools` that trimmed copy as
`command_env`, so a command the model runs can't read the key that the model
runs on.

## MCP Servers

The MCP servers you've configured in Zed reach the model beside the
workspace tools, each tool named `mcp__<server>__<tool>`. A server's call can
do anything that server can, so it asks first in Manual and in Accept edits,
the same as a command, and the prompt offers to allow that one tool for the
rest of the thread. A server that fails to start is left out of the thread
with a warning on the agent's stderr, which Zed also shows as a notice at
the thread's first prompt, and the thread carries on without it.

## Threads and the Context Ring

Threads are kept under `~/.local/state/fascicle-acp-coder/sessions`, or
under `$XDG_STATE_HOME` when that's set, so Zed can open one again after the
agent restarts. `--sessions <dir>` keeps them somewhere else. Keep the
directory outside every workspace you open, since each file holds a whole
conversation. A thread comes back as you saw it, with its tool cards, its
diffs, and its commands' output, and deleting it from Zed's history deletes
its files.

`--context-window <tokens>` gives Zed the context window that it draws its
context ring against, and the ring shows the thread's cost beside it. Give
the window that your provider lists for the model. With more than one
`--model`, the one window stands for all of them, so give the smallest.
Without the flag, Zed draws no ring.

## Logging In

The provider's key can sit in the `env` of the agent server entry, as the
entry below has it, and nothing more is needed. Leave it out, and a new
thread fails with a login prompt in a client that offers one. Zed offers to
run the login in a terminal: it starts this agent with `--login`, which asks
for the key without showing what you type and writes it to
`~/.config/fascicle-acp-coder/openrouter-credentials.json` (under
`$XDG_CONFIG_HOME` when that's set, and named for the provider under
`--provider`). The file holds the key in plain text, readable by you alone,
the way `~/.aws/credentials` does. The key in `env` wins when both are there,
and the login's Log out deletes the file. Log in again with another key, and
the next thread that you open runs on that one.

You can run the same login yourself:

```bash
pnpm exec tsx examples/acp-coder/main.ts --login
```

A client that shows no login prompt for a thread it reopens, as kandev
doesn't, needs the key in `env`.

## How Hard It Thinks

`--effort` sets how hard the model thinks before it answers. It takes `low`,
`medium`, `high`, `xhigh`, or `max`, and it's unset by default. `none` is the
same as leaving it out, since neither one sends anything to the provider.

Claude Sonnet 5.5 thinks without the flag. It decides at each step whether
the work in front of it needs thinking through, and OpenRouter sends back a
summary of what it thought. So Zed already shows a thought block on a step
that took some reasoning, and none on a step that went straight to a tool
call. `--effort high` asks it to think more often and for longer, so more
steps get a thought block and each block runs longer, while every step
spends more output tokens and starts its reply later. `--effort low` asks it
to think less.

To set it in Zed, add `"--effort", "high"` to the `args` of the entry below.

This agent has no effort picker. It doesn't pass an `efforts` list to `serve_acp`, so Zed shows no effort option in the toolbar, and the effort is fixed for the whole run by the flag. [acp-agent](../acp-agent/) shows the picker, and [docs/acp-sessions.md](../../docs/acp-sessions.md#effort) explains how to add one.

## Prompt Caching

Every step of a coding turn sends the whole session back to the model,
system prompt and workspace tools included, so a long turn pays for the same
prefix again and again unless the provider caches it. When the model is
Claude, which is any `--model` that starts with `anthropic/` or any model on
`--provider anthropic`, `main.ts` sets `cache: '5m'` on the coder's model
call. On OpenRouter, where caching is opt-in, that's what turns it on, and
every step after the first reads the prefix back at a fraction of the input
price. A model from another vendor gets its provider's default, since OpenAI
and Gemini cache on their own. [docs/providers.md](../../docs/providers.md#prompt-caching)
has the details, and the run's trajectory shows each turn's `cache_hit_ratio`.

## Run in Zed

Add a custom agent server to Zed's `settings.json`, the same way as for
[acp-agent](../acp-agent/README.md#run-in-zed), with this example's `main.ts`,
a model, your OpenRouter key, and a `PATH`:

```jsonc
{
  "agent_servers": {
    "Fascicle coder": {
      "type": "custom",
      "command": "/abs/path/to/fascicle/node_modules/.bin/tsx",
      "args": [
        "--tsconfig", "/abs/path/to/fascicle/tsconfig.json",
        "/abs/path/to/fascicle/examples/acp-coder/main.ts",
        "--model", "anthropic/claude-sonnet-5.5",
        "--model", "openai/gpt-5.5",
        // The context window your provider lists for these models, in
        // tokens, for Zed's context ring.
        "--context-window", "<tokens>"
      ],
      // To start each thread in a mode other than Manual, uncomment this and
      // name the mode ("accept_edits" or "auto"). Zed reads this setting, and
      // not "default_mode", for an agent like this one.
      // "default_config_options": { "mode": "accept_edits" },
      "env": {
        "OPENROUTER_API_KEY": "sk-or-...",
        "PATH": "/usr/local/bin:/usr/bin:/bin"
      }
    }
  }
}
```

`PATH` is there for the commands. Each one starts with `/bin/sh -c`, which
reads no shell profile, so a `node` or `pnpm` that nvm, fnm, volta, or asdf
puts on your terminal's path can still come back as `command not found` here.
Put the directories that `dirname "$(command -v node)"` and
`dirname "$(command -v pnpm)"` print at the front of it.

Then open a scratch repository that has a test command (a `package.json`
whose `test` script runs `node --test` is enough), start a thread with
"Fascicle coder", and work through these:

1. Ask it to explain a file. Read cards should appear, and following the
   agent should open the file.
2. Ask for a change. A permission request should show the diff. Allow it, and
   the card should keep the diff.
3. Ask it to run the tests. A permission request should show the command, and
   the card should show the output.
4. Choose "Always allow `pnpm test` this session", then ask for another test
   run. It shouldn't ask again.
5. Switch to Accept edits in the mode picker and ask for another change. It
   should edit without asking, but still ask before a command.
6. Ask it to run `sleep 60 && echo done`, allow it, and press stop. The turn
   should end as cancelled, and `pgrep -fl 'sleep 60'` should find nothing.
7. Ask it to read a file outside the project. The tool should refuse, and the
   agent should say why.
8. Pick the other model in the model picker and repeat step 2. The change
   should come from the new model, with the earlier turns in its context.
9. Watch the context ring under the thread. It should fill as the turns go
   on, with the cost beside it.
10. Add an MCP server to Zed's `context_servers`, start a new thread, and ask
    for something that needs one of its tools. A permission request should
    name the tool as `mcp__<server>__<tool>`.
11. Quit Zed, open it again, and open the thread from the agent panel's
    history. Its messages, its tool cards with their diffs and output, its
    title, and its model should all come back.
12. Delete a thread from the history. Its file and its `.turns` directory
    should be gone from the sessions directory.
13. Take `OPENROUTER_API_KEY` out of `env`, restart the agent, and start a
    thread. Zed should offer the login, and the thread should start once the
    terminal login has the key.

Two more checks round it out. Switch to Auto, ask for a change and a test
run, and neither should ask. And start a long command again, quit Zed while it
runs, and `pgrep` should find nothing left behind.

## How to Run Directly

The agent waits for an ACP client on stdin and serves until stdin closes, so
one `initialize` request piped in is a quick check that it starts and answers
in JSON-RPC:

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}' \
  | pnpm exec tsx --env-file=.env examples/acp-coder/main.ts
```

## What You'll See

In Zed, the checklist above is the tour: read cards, diffs that ask first, command output, an always-allow choice, and threads that come back after a restart. Run directly, the agent answers the `initialize` request with one line of JSON.

## Read Next

- [docs/acp-coding.md](../../docs/acp-coding.md) covers the workspace tools, the modes, the permission prompts, and MCP servers.
- [docs/acp.md](../../docs/acp.md) covers what a turn carries, where credentials come from, and every `serve_acp` option.
- [docs/acp-sessions.md](../../docs/acp-sessions.md) covers models, effort, and keeping threads.
- [Lesson 14, Give the Model Hands](../../docs/learn/14-give-the-model-hands.md) teaches tools for a model call.
