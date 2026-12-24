# Coding Sessions over ACP

A coding agent reads the files in your project, changes them, and runs your commands, all from inside the editor. This page covers the parts of `fascicle/acp` that make that safe to hand to a model: the workspace tools, the modes that decide how often the agent asks first, the permission prompts, the rules for commands, and the MCP servers that the editor can lend a session. It assumes you've read [Serving a Flow over ACP](./acp.md).

A flow that only answers needs nothing beyond what [Serving a Flow over ACP](./acp.md) covers. A coding agent has to read the user's repository, change it, and run its tests, and it can't count on the editor for any of that. ACP lets a client offer its own file system and terminal, but Claude Agent stopped using them in v0.18.0, the ACP v2 draft drops them, and the hosts that run agents beyond Zed don't offer them. So the agent owns its tools. `workspace_tools(session)` gives a flow six of them, which work on the files on disk in the session's workspace, and the editor does the two things that only it can do. It shows the work, and it asks the user before anything changes.

<!-- snippet: check -->
```ts
import { create_engine, model_step } from 'fascicle'
import { serve_acp, workspace_tools } from 'fascicle/acp'

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
  defaults: { model: 'anthropic/claude-sonnet-5.5' },
})

await serve_acp({
  name: 'coder',
  flow: (session) =>
    model_step({
      engine,
      id: 'coder',
      system: 'You are a coding agent. Read the code before you change it, and run the tests after.',
      tools: workspace_tools(session),
      max_steps: 100,
      on_tool_approval: session.approve,
    }),
  engine,
})
```

The flow is a function of the session, because the tools and `session.approve` belong to it. `session.approve` goes in as the model call's `on_tool_approval`, and it's what asks in the editor before an edit or a command runs. [`examples/acp-coder/`](../examples/acp-coder/) is this agent with a system prompt worth starting from, and its README has a test that walks through every part of this section in Zed.

## The Workspace Tools

| Tool | Input | What it does |
| --- | --- | --- |
| `read_file` | `path`, `offset?`, `limit?` | returns the file with numbered lines, at most `read_limit_lines` of them, and says how to read the rest. A line past 2000 characters is cut with a marker, and a binary file is refused |
| `list_files` | `pattern?`, `path?` | lists the files under a directory that match a glob, in sorted order, and stops at 1,000 with a note that gives the total |
| `search` | `pattern`, `path?`, `glob?` | searches file contents with a JavaScript regular expression and returns up to 100 matches as `path:line: text`, skipping binary files |
| `write_file` | `path`, `content` | creates or overwrites a file, along with any directories missing on the way to it |
| `edit_file` | `path`, `old_text`, `new_text`, `replace_all?` | replaces an exact match, and fails when `old_text` isn't there, or when it matches more than once without `replace_all` |
| `run_command` | `command`, `timeout_ms?` | runs the command with `/bin/sh -c` in `cwd` and returns what it printed and its exit code (see [Commands](#commands)) |

They're plain `Tool` values, so a flow can filter them, set its own beside them, or wrap them. A wrapper takes the place of the tool that it wraps, since a call that holds two tools under one name throws `engine_config_error`. A read-only critic, say, takes `read_file`, `list_files`, and `search`, and leaves the writes and the shell alone.

Within a session, `workspace_tools` reserves its six names. A tool of the flow's own under one of those names throws `engine_config_error` when it sits in one call with the workspace tool, so it can stand only in a call that leaves the workspace tool out. The permission prompt knows the session's own calls by more than their name, because each workspace tool marks the input that it's asked about, and only a marked call gets a diff, **Allow all edits this session**, or an "always" for its command. A tool of the flow's own under one of those names gets the plain prompt, and no grant ever covers it. The tools in `session.mcp_tools` can't take one of those names, since each one's starts with `mcp__`. A card opens with nothing but the name that the model called, though, so in a session that has built the workspace tools, a tool of your own under one of those names is drawn the way the workspace tool is. Give your own tools names of their own. A wrapper that keeps a workspace tool's `needs_approval` keeps its prompt, and one that replaces it gets the plain prompt.

`workspace_tools` takes its options as a second argument:

- `read_limit_lines` is the most lines one `read_file` call returns (default 2000).
- `ignore` names the files and directories that `list_files` and `search` skip wherever they turn up in a path (default `['.git', 'node_modules']`). Neither tool reads `.gitignore`, so a `dist/` or a `coverage/` folder is fair game unless `ignore` names it.
- `search_timeout_ms` is how long one search may run before it's stopped (default 30 seconds). Raise it for a repository that's too large to search in that time.
- `command_timeout_ms` is how long a command may run before it's killed, unless the call sets its own `timeout_ms` (default two minutes).
- `output_limit_bytes` is the most output one command returns before it's cut, with a note that says so (default 32,000 bytes).
- `command_env` replaces the environment that commands run with (see [Commands](#commands)).

A search runs in a worker thread, inside the budget that `search_timeout_ms` sets. JavaScript's regular expressions backtrack, so a pattern such as `(a+)+$` can run for minutes against one long line, and the worker is what lets a cancel or the budget stop it mid-match. The model gets back a tool error that tells it to simplify the pattern or narrow the search.

A write or an edit reads the whole file it changes, so the change can be shown as a diff, and it refuses a file over 1,000,000 bytes before it opens it. A diff carries the file's whole text twice, once as it was and once as it will be, and the card's closing update carries it again, so the refusal tells the model to change a file that size with `run_command` instead.

## What the File Tools Can Reach

A path can be absolute or relative to `cwd`. The file tools accept it only when its real path, with every symlink resolved, lands under `cwd` or under one of the additional directories that the client sent with `session/new`. The agent advertises `sessionCapabilities.additionalDirectories`, which is how a client widens the workspace beyond `cwd`, unless the config sets `additional_directories: false`, for an agent that works in `cwd` alone. The roots themselves are resolved the same way, once, when the client sends them, so a project that sits behind a symlink still works (on macOS, everything under `/tmp` and `/var` does). A path that doesn't exist yet, such as the file a `write_file` is about to create, is checked through the nearest directory on its way that does exist, so a new file under a symlink that points out of the workspace is refused as well. A refusal is an ordinary tool error that names the allowed roots, and the model reads it and tries a path that fits.

A workspace with several folders meets an agent that sets `additional_directories: false` the same way in every client. ACP lets a client send `additionalDirectories` only when the agent advertises the capability, so a client that follows the protocol opens the session on `cwd` alone, and one that sends them anyway has its `session/new` refused. Zed, as its source reads at commit `e39fb7c2e0` (main on 2026-10-19), opens the session on the workspace's first folder, and after that the file tools refuse a path into any of the others, naming `cwd` as the only root.

An agent that sets `workspace: false` has no roots at all, because it never looks for the editor's folder on its own machine. It still wants an absolute `cwd`, and it refuses additional directories the way `additional_directories: false` does. A flow that hands its model the workspace tools anyway gets nothing from them. Every call to a file tool or to `run_command` fails with an error telling the model that this agent works on no files, so it answers without them instead of trying one path after another. A command can't run in that `cwd` either, since nothing checked it, and on this host it may name no directory or the wrong one. A stdio MCP server still starts in `cwd`, so an agent on another host that also sets `mcp_servers: true` can connect only to the servers that speak HTTP.

Inside the workspace, the writes stay out of two places. `write_file` and `edit_file` refuse any path that passes through a file or a directory named `.git` or `node_modules` anywhere under a root, so a nested repository's `.git` counts, and so does a worktree's, which is a file that points git at its real directory. Git runs what its directory holds (a hook, or the program that `core.fsmonitor` names), and a package manager runs what `node_modules` holds (everything in `.bin`). A change in either never shows in `git diff`, so an edit there would be code that runs on your next command without your ever seeing it. The check reads the path as the model wrote it and as its symlinks resolve, which means a symlink into `.git` is refused, and so is a `.git` that's a symlink itself. Names compare the way a case-insensitive file system and Windows compare them, so `.GIT` and `.git.` count as `.git`. No mode lifts the refusal. The model gets an error that names the directory and tells it to use `run_command`, which asks first in Manual and in Accept edits.

Containment binds the file tools only. A command runs through `/bin/sh`, and a shell reaches anything you can, your SSH keys and every other repository included. That's why Manual asks before every command. [SECURITY.md](../SECURITY.md#workspace-tools-fascicleacp) says what each tool can touch.

## Modes

Each session runs in one of three modes, which set how often the agent asks before it acts. Reads and searches never ask.

| Mode | Asks before an edit | Asks before a command |
| --- | --- | --- |
| Manual (`manual`), the default | yes | yes |
| Accept edits (`accept_edits`) | no | yes |
| Auto (`auto`) | no | no |

The user picks one in Zed's mode picker and can switch at any point, mid-turn included, since each tool reads the mode when it's called. `default_mode` in the config sets the mode that a session starts in, and in Zed, `"default_config_options": { "mode": "accept_edits" }` on the agent server entry picks another one for that editor, keyed by the option's id. Zed doesn't read its older `default_mode` setting for an agent whose session carries config options, as this one's does, and it writes `default_config_options` itself when the user picks a mode. ACP reports a mode two ways, as the session's `modes` and as a config option in the `mode` category. A client reads one or the other, so the agent keeps the two in step and tells the client both ways whenever either one changes.

Accept edits writes without asking, and an edit to a file that git ignores never shows in `git diff`. A `.env` that a script loads with `--env-file`, an `.envrc`, or a generated config can change under you and leave nothing for a review to catch. The file tools stay out of `.git` and `node_modules` (see [What the File Tools Can Reach](#what-the-file-tools-can-reach)), but every other ignored file is theirs to write, so Manual is the mode for a checkout whose ignored files matter.

Auto runs commands with nobody watching, so it belongs in a container or a throwaway worktree. Don't point it at a checkout you'd mind losing, or run it anywhere a command could read credentials you'd mind it sending somewhere.

An agent that runs on the host leaves Auto out with `modes: ['manual', 'accept_edits']`, and every client then gets the same thing from it. The session reports Manual and Accept edits alone, both as its `modes` and as the `mode` option's values, so a picker lists those two. `session/set_mode` and `session/set_config_option` refuse Auto as they refuse a mode they don't know, with invalid params (-32602) whose message lists the modes on offer, and the session keeps the mode it was in. So no client can switch the session into Auto, mid-turn included, and every command asks through its own gate, with its "always" for the command line. A client's stored default can still name the mode that the agent leaves out, as `"default_config_options": { "mode": "auto" }` left over on a Zed entry does. A client that sends it gets that same refusal, and the session stays in the agent's default. Zed, as its source reads at commit `e39fb7c2e0` (main on 2026-10-19), never sends it. It skips a stored value that the session's `mode` option doesn't list, with a warning in its log, so the session starts in the agent's default.

## Permission Requests

When the mode says to ask, `session.approve` sends `session/request_permission` with the call's card, so the prompt sits on the card that the user is already looking at. The request names a kind only for a workspace tool. Zed applies a request's fields to the card that it already drew, so a card that a flow's own `to_updates` opened as `execute` keeps its terminal look while the call waits for an answer. For an edit, the agent works out the change on disk first and the prompt shows that diff, so the user approves the change itself rather than a summary of it. The call then makes that change or none. If the file changed while the prompt was open, **Allow** writes nothing, and the model is told to read the file again. When the change can't be worked out, as for a file over that size limit or a path into `.git`, the prompt shows why in place of the diff, and that's the error the call fails with if it's allowed. A prompt offers these options:

- **Allow** runs this one call.
- **Allow all edits this session**, offered for an edit when the agent offers Accept edits, switches the session to that mode, the way Claude Agent's does. The agent tells the client, so Zed's mode picker follows. An agent whose `modes` leave out Accept edits offers an edit only **Allow** and **Reject**.
- **Always allow `pnpm test` this session**, offered for a command, covers that exact command line, and only the whitespace at its ends is ignored. A later `pnpm test` runs without asking, but `pnpm test --watch=false` asks again, since one flag can change what a command does: `find . -name '*.ts'` lists files, and `find . -delete` removes them. The whitespace inside a command counts too, because `rm "a  b"` and `rm "a b"` name different files.
- **Reject** refuses the call.

A command that holds shell control syntax (`;`, `&`, `|`, `>`, `<`, a backtick, `$(`, or a newline) is never offered "always", and no grant ever covers it, since anything can follow a `;` or a `|`. So `pnpm test && curl … | sh` asks every time, whatever the user has allowed before. A grant lives in the agent's memory and ends with the session.

The check never fails open. A rejection, a prompt the client cancels, an answer the prompt never offered, and a request that fails for any reason all deny the call. The tool doesn't run, and the model is told that the call was refused, so it can say so or try another way. Cancelling the turn while a prompt is open withdraws the prompt.

## Commands

`run_command` hands its string to `/bin/sh -c` in `cwd`, as the leader of a process group of its own. A cancelled turn, a timeout, and the shell's own exit each kill that whole group, so a test runner's workers and a server started with `&` die along with it. A command that moves work into a group of its own, as a daemon does, takes that work out of reach, the way it would from Ctrl-C in a terminal. `run_command` is POSIX-only for now. On Windows it refuses with a message that says so, and the file tools still work.

`/bin/sh -c` reads no shell profile, so a `node` or a `pnpm` that nvm, fnm, volta, or asdf puts on your terminal's path can still come back as `command not found`. That's why [acp-coder's Zed snippet](../examples/acp-coder/README.md#run-in-zed) sets `PATH` in the agent server's `env`. Put the directories that hold your tools at the front of it.

A command inherits the agent's environment by default, provider keys included, so any command the model runs can read the key that the model itself runs on. `command_env` replaces that environment whole, with nothing merged in, so it needs the `PATH` the commands use as well. acp-coder builds its `command_env` from `process.env` minus the keys its providers read.

When the editor ends the agent, `serve_acp` aborts every run before it exits, so the commands die first, whether the editor closes stdin or sends SIGTERM or SIGINT. SIGKILL is the one case that leaves commands running. No process can catch it, so the agent never gets the chance to kill their groups.

## How Calls Look in Zed

Each workspace tool's card looks the way Claude Agent's do, with a kind that picks its icon and a title that reads like the call, its paths relative to `cwd`:

| Tool | Kind | Title | The card also shows |
| --- | --- | --- | --- |
| `read_file` | `read` | `Read src/a.ts (1 - 40)` | a location at the first line it read, and the numbered lines in a code block |
| `list_files` | `search` | `Find` with the directory and the glob | the listing in a code block |
| `search` | `search` | the grep command line that does the same search, such as `grep --include="*.ts" "todo" src` | the matching lines in a code block |
| `write_file` | `edit` | `Write src/a.ts` | the diff, with no old text for a new file |
| `edit_file` | `edit` | `Edit src/a.ts` | the diff, and a location at the first line it changed |
| `run_command` | `execute` | the command line | what it printed and how it ended |

Only a session that has built the workspace tools draws these cards. In a session that never called `workspace_tools`, a tool under one of these names gets the plain card, with its name as its title. A tool from anywhere else gets the plain card too, and that includes the `web_fetch` and `web_search` that [`fascicle/web`](./web.md) builds.

A write's or an edit's diff is worked out before the call runs, so the card keeps it in every mode, not only when a prompt asks. A command's output goes to a terminal on the card when the client advertises Zed's terminal extension (`_meta.terminal_output`), and into the card as a `console` code block otherwise. A read, a listing, or a search shows the text that the model read in a code block with no info string, so the `*`, `#`, or backtick in a matching line shows as it is rather than rendering as markdown. Each card keeps that text in `rawOutput` too, which is what hosts other than Zed read, and a failed call shows its error instead.

Location lines count from 1, as Claude Agent's do. Zed reads them as counting from 0, so following the agent lands one line below the line it read or edited, exactly as it does with Claude Agent. Matching Claude Agent means a user who switches between the two lands on the same line, and a fix on Zed's side fixes both at once.

Zed's Review Changes panel stays empty, because Zed fills it only from writes that go through the client's `fs/write_text_file`, and these tools write to disk themselves. A file with unsaved changes in Zed conflicts once the agent writes it. Claude Agent has both gaps too.

Each card's id carries the turn, the model call's `step_id`, and how many times that step has started in the turn. So a model call under `loop` or `retry` opens fresh cards on every run, even on Ollama, which numbers its tool calls from zero on every call. Only calls that run at the same time can still cross. Two Ollama model calls under `parallel`, or one model call run twice at once under `map`, can hand a card the other call's diff or output. A coding agent whose model calls run one after another never meets either case.

## MCP Servers

Zed sends the MCP servers you've configured with every new session. An agent that sets `mcp_servers: true` connects to each one as the session opens and hands their tools to the flow builder as `session.mcp_tools`, so the flow puts them beside its own:

<!-- snippet: check -->
```ts
import { create_engine, model_step } from 'fascicle'
import { serve_acp, workspace_tools } from 'fascicle/acp'

const engine = create_engine({
  providers: { openrouter: { api_key: process.env['OPENROUTER_API_KEY'] ?? '', transport: 'native' } },
  defaults: { model: 'anthropic/claude-sonnet-5.5' },
})

await serve_acp({
  name: 'coder',
  mcp_servers: true,
  flow: (session) =>
    model_step({
      engine,
      id: 'coder',
      tools: [...workspace_tools(session), ...session.mcp_tools],
      max_steps: 100,
      on_tool_approval: session.approve,
    }),
  engine,
})
```

The agent connects through `mcp_client` from `fascicle/mcp`, so it needs the `@modelcontextprotocol/sdk` peer. It tells the editor that it speaks stdio and HTTP. A stdio server starts in the session's `cwd` with the variables that its entry in Zed sets, on top of the MCP SDK's own short list (`HOME`, `PATH`, and a few more), so it doesn't inherit the provider keys. Each tool is named `mcp__<server>__<tool>`, the form Claude Code uses, so tools from two servers don't collide and none of them takes a workspace tool's name. The server's name is cut down to letters, digits, `_`, and `-` on the way. A provider takes a tool name of 64 characters at most, and the engine refuses two tools under one name, so a name that runs longer, or one that another tool already took, is cut and ends in a short hash. The tool still calls its server under the name the server gave it.

A server that fails to connect, or that uses a transport the agent doesn't speak (SSE), is left out with a warning on stderr rather than failing the session, so one broken entry in Zed's settings can't stop every thread. A server that answers 401 is left out the same way, and its warning says that the entry sends no token the server accepts, so you know to fix its headers. An editor that shows notices, as Zed does, also gets the warning as a `notice`, at the thread's first prompt for a new session and before the answer for one that's loaded or resumed. A server's `env` and `headers` values are credentials, so the warning names the server and its error with those values cut out of the error text, and the agent never writes a server's entry to the store. A value of eight characters or more is cut wherever it appears. A value of three to seven characters, such as `true` or `8080`, is cut only where it stands whole, so it doesn't take pieces out of every word and number in the message. A value of one or two characters, such as `1`, isn't cut at all, since cutting it would take the `1` out of `exit 1` and the last octet out of `127.0.0.1`. A secret under three characters is therefore not cut, and an error that quotes it shows it. The one failure that does stop a session is a missing `@modelcontextprotocol/sdk`, which fails `session/new` with the install line.

An MCP tool can do anything its server can, so each call asks first whenever the session's mode asks before a command, which is in Manual and in Accept edits but not in Auto. The prompt offers **Always allow mcp__github__create_issue this session**, which covers that one tool from then on. The prompt knows the session's MCP calls the way it knows its workspace calls, by the input each tool marks, so a tool of the flow's own that copies an MCP tool's name gets the plain prompt.

The servers stay connected as long as the session does. The agent closes them when the editor closes the session with `session/close`, which also cancels a turn that's running, and it closes every session's servers when the editor disconnects. A stored session opened again with `session/load` or `session/resume` connects to the servers that the request sends. A session that's still open keeps the ones it has when the request sends the same list, or none. When it sends a different list, the agent connects to the new servers and builds the session's flow again, as it does for a model switch, so the next turn has the new tools. The old servers close once the turn that's running has finished with them. A host can hand a waiting session new servers this way. **Always allow** holds only while the tool's server keeps the entry that it had when you gave it, so when a host points `db` at another database, the next call asks again.

Without `mcp_servers`, the agent ignores the list, and a flow that needs an MCP server's tools can connect to it itself with `mcp_client`.
