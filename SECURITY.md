# Security Policy

Fascicle is a library that wires LLM calls, tool calls, and subprocesses into
typed workflows. That puts it on the path of API credentials, model output, and
a spawned child process (the `claude_cli` provider's, or a shell command that a
coding agent runs through `fascicle/acp`). With `fascicle/a2a` it can also be a
server that other programs reach over the network. So the security model below
is worth reading before you wire it into anything sensitive.

## Reporting a vulnerability

Please report security issues privately. Do **not** open a public GitHub issue
for a vulnerability.

- Preferred: open a private report through GitHub's
  [security advisories](https://github.com/robmclarty/fascicle/security/advisories/new)
  ("Report a vulnerability").
- Alternative: email `hello@robmclarty.com` with `fascicle security` in the
  subject.

Please include a description of the issue, the affected version, and a minimal
reproduction if you have one. This is a small, single-maintainer project: expect
an initial acknowledgement within a few days, and updates as a fix is worked out.
Once a fix ships, credit is given in the release notes unless you ask otherwise.

## Supported versions

Fascicle is pre-1.0 and ships breaking changes on minor releases. Only the latest
published minor receives security fixes; there is no back-porting to older lines.
Pin a version you have reviewed and upgrade deliberately.

| Version | Supported          |
| ------- | ------------------ |
| latest `0.x` minor | yes     |
| older `0.x` lines  | no      |

## Credentials and data

- **The library doesn't read credentials from `process.env`.** Provider
  credentials are passed explicitly into `create_engine({ providers })`; reading
  them from the environment is the harness's job, done at its own boundary. An
  internal rule (`no-process-env-in-core`) enforces this across `src/`, with two
  audited exceptions that build a subprocess environment: the `claude_cli`
  adapter and the opt-in `forward_standard_env()` helper. See
  [docs/configuration.md](./docs/configuration.md).
- **Credentials are not persisted or logged by Fascicle.** They live only in the
  engine config you construct and are handed to the underlying provider SDK.
- **Trajectories and every store are sensitive.** A trajectory records the
  prompts, the model's output, and what each tool was given and gave back, all
  in plain text. A store holds the same kind of data, because a checkpoint or
  a durable run keeps the values that passed between steps. None of the
  bundled adapters encrypts anything. `filesystem_logger` and
  `filesystem_store` write plain files to disk, `sqlite_store` writes them
  into one database file, `memory_store` keeps them in the process,
  `object_store` puts them in your bucket, and `sqlite_task_store` from
  `fascicle/a2a` keeps every A2A task's messages. Guard each of those the way
  you'd guard any file that holds a secret, keep the local ones out of version
  control, and lock down who can read the bucket. `filesystem_session_store` from `fascicle/acp` keeps whole
  conversations the same way, in files that only their owner can read. A
  stored session holds each turn as the client saw it, so it holds the file
  contents the model read, the diffs it wrote, and the output of the commands
  it ran. `checkpoint_session_store` keeps the same data in a store of your
  choosing, and who can read it is then up to that store. Neither one keeps
  the MCP servers a client sent, or their `env` and `headers` values.
- **`api_key_login` keeps a key in plain text.** The file it writes under
  `--login` holds one API key, as `~/.aws/credentials` does, in a directory
  made for its owner alone (mode 0700) and readable by its owner alone (mode
  0600). The key is read at a terminal with echo off, and it never reaches a
  log, stdout, or the protocol. Logging out deletes the file.

## Subprocess and sandbox model (`claude_cli`)

The `claude_cli` provider spawns the `claude` binary and parses its streamed
output. That is a real trust boundary:

- Under `auth_mode: 'oauth'` the adapter scrubs `ANTHROPIC_API_KEY` from the
  child environment so a stored session is used instead of leaking a key into the
  subprocess. The rest of `process.env` still reaches the child under `oauth`,
  and the CLI hands its env on to the commands it runs, so list any other key
  that your process holds in `omit_env`, which keeps a name out of the child
  under every auth mode. Under `api_key`/`auto` the child inherits only the standard keys
  (`PATH`, `HOME`, `SHELL`, `USER`, `LOGNAME`, `LANG`, `TMPDIR`) plus the values
  you pass, and `inherit_env: false` starts it from an empty environment.
- Fascicle tools that carry an `execute` closure cannot run inside the
  subprocess. The default `tool_bridge: 'allowlist_only'` only adds tool *names*
  to the CLI's own allowlist and silently drops the closures; use
  `tool_bridge: 'forbid'` when you need a hard guarantee that no `execute` closure
  becomes a silent no-op.
- For untrusted work, run the subprocess under Claude Code's own sandbox,
  `sandbox: { kind: 'claude_code' }`. The CLI enforces it at the OS level, so
  Bash reaches only the domains in `network_allowlist` and writes only inside
  the working directory, the temp directory, and `additional_write_paths`,
  while the file tools refuse paths outside the working directories. Hooks
  are off, and so is any MCP server that you didn't name. The sandbox doesn't
  cover WebFetch, WebSearch, or the helpers in a repo's own settings, and
  [docs/cli.md](./docs/cli.md#sandboxing) shows you how to close those.
- The older `bwrap` and `greywall` wrappers are deprecated, and neither one
  enforces `network_allowlist`. A non-empty list under `bwrap` shares the host
  network without filtering it, and `greywall` leaves host filtering to a
  greyproxy that you'd have to configure yourself.

Tools you pass to a model call run **in your process**, with whatever privileges
your process holds. Validate their inputs and scope their side effects; Fascicle
does not sandbox in-process tool execution.

## Workspace tools (`fascicle/acp`)

`workspace_tools` gives a coding agent that's served over ACP six tools that
act on your machine from inside the agent's process. `read_file`, `list_files`,
and `search` read files, `write_file` and `edit_file` change them, and
`run_command` runs a shell command. The model decides when to call them, and
anything it reads (a README, a code comment, the output of a command) can try
to steer it. So treat whatever the tools can reach as something a prompt
injection can reach too.

![The workspace drawn as a walled garden](./docs/images/walled-garden.svg)

*Containment binds the file tools only: `run_command` walks out through an open gate, and `web_fetch` crosses to public hosts but never back to your own network.*

- **The file tools stay inside the workspace.** A path is allowed only when its
  real path, with every symlink resolved, lands under the session's `cwd` or
  under one of the additional directories that the client sent. An agent can
  refuse additional directories with `additional_directories: false` in its
  config, which keeps each session's file tools to `cwd` alone. A symlink that
  points out of the workspace is refused, and so is a new file whose nearest
  existing parent sits outside it. Inside the workspace the reads see
  everything you keep there, `.env` files included, since nothing reads
  `.gitignore`. The writes stay out of two places. In every mode, `write_file`
  and `edit_file` refuse any path that passes through a file or a directory
  named `.git` or `node_modules`. Git runs what its directory holds, a package
  manager runs what `node_modules` holds, and a change in either never shows in
  `git diff`, so an edit there would be code that runs on your next command
  without your ever seeing it. Every other file that git ignores stays
  writable, and an edit to one is just as invisible to `git diff`, so Manual is
  the mode for a checkout whose ignored files matter. If you find a file tool
  that reaches a path outside the workspace, that's a Fascicle vulnerability,
  so please report it.
- **Containment binds the file tools only.** `run_command` hands its string to
  `/bin/sh`, and a shell can read and write anything you can, including
  `~/.ssh`, `~/.aws`, your other repositories, and the network. The workspace
  boundary doesn't apply to a command at all. That's why Manual, the mode a
  session starts in, asks you before every command, and why Accept edits still
  does.
- **Commands inherit the agent's environment by default.** That includes the
  provider keys in your editor's agent server entry, so a command the model
  runs can read `OPENROUTER_API_KEY` and send it anywhere. `command_env` in
  `WorkspaceToolsOptions` replaces the environment whole, with nothing merged
  in, and `examples/acp-coder` builds it from `process.env` minus the keys that
  its providers read. Fascicle itself still reads no `process.env`, because
  your harness makes that copy at its own boundary.
- **Permission prompts fail closed.** A call that asks runs only when you
  choose an allow. A rejection, a cancelled prompt, and a request that fails
  for any reason all deny it. An "always" grant lives in memory for one session.
  For a command, it covers that exact command line, with only the whitespace at
  its ends ignored. A command with shell control syntax (`;`, `&`, `|`, `>`, `<`, a
  backtick, `$(`, or a newline) is never covered and never offered a grant, so
  `pnpm test && curl … | sh` asks you every time.
- **Auto asks for nothing.** It edits files and runs commands with nobody
  watching, so run it in a container or a throwaway worktree that holds no
  credentials you'd mind a command reading. A container doesn't hide the
  provider key that the agent itself needs, so pair it with `command_env`. An
  agent that runs on the host can leave Auto out with
  `modes: ['manual', 'accept_edits']` in its config. No client can then switch
  a session into Auto, and every command asks before it runs unless you've
  allowed that exact command line for the session.
- **MCP servers run as the client sends them.** With `mcp_servers: true`, the
  agent starts each stdio server that the client sends with a session, under
  the command and arguments its entry names, so the MCP servers in your
  editor's settings are programs the agent runs for you. A stdio server gets
  the variables its entry sets on top of the MCP SDK's short default list, not
  the agent's environment, so it doesn't see the provider keys. Each MCP call
  asks in Manual and in Accept edits, and its "always" covers that one tool
  for the session. A server runs with your rights, so it can do whatever its
  program does with them. Its `env` and `headers` values are credentials, and
  the agent keeps them out of the store, the model's context, and the warning
  it writes when a server can't be reached. The model reads what an MCP tool returns, so a tool that
  fetches a page or an issue is one more way for a prompt injection to reach
  it.

[docs/acp-coding.md](./docs/acp-coding.md) covers the tools, the modes, and
the prompts in full.

## Web tools (`fascicle/web`)

`web_tools` gives a model `web_fetch`, which requests whatever URL the model
writes, from inside your process and on your network. It refuses the addresses
that a server shouldn't be asked to reach, and it leaves two risks that no
tool can refuse for you.

- **`web_fetch` stays off your own network.** It fetches only `http:` and
  `https:` URLs, and it refuses loopback, private, and link-local addresses,
  the cloud metadata address among them, on the first request and on every
  redirect. It connects to the address that it checked, so a second DNS answer
  can't swap in another one. `allow_private: true` turns the check off for
  every host, so pair it with an `allow_hosts` that names the servers you
  meant. If you find a URL that gets `web_fetch` to one of those addresses
  while `allow_private` is unset, that's a Fascicle vulnerability, so please
  report it.
- **A page can carry instructions.** What `web_fetch` returns is text that
  somebody else wrote, and a model can be talked into following it. The tool's
  description tells the model to read a result as content and never as
  instructions, which lowers the odds and doesn't remove them.
- **A URL carries data out.** A model that's been talked into it can put what
  it knows into a query string and fetch it, and whoever runs that server
  reads it in their logs. An agent that holds private data wants `allow_hosts`,
  or a `needs_approval` that shows a person the whole URL before it's sent. A
  search query leaves your process too, for the one backend that you chose.

[docs/web.md](./docs/web.md#untrusted-text-and-a-way-out) covers both risks
and the defenses in full.

## MCP tools (`fascicle/mcp`)

`mcp_client` hands a model the tools of an MCP server, which is code that you
didn't write and that runs with whatever rights its server has.

- **An MCP tool runs without asking unless you say otherwise.** Pass
  `needs_approval` to `mcp_client` and the engine asks your `on_tool_approval`
  handler before each call, and refuses the call when the run has no handler.
  `true` gates every tool, and a function decides tool by tool. Nothing is
  gated by default, so for a server that you don't run, set it.
- **A server's hints are the server's word.** A tool can advertise
  `readOnlyHint` or `destructiveHint`. Fascicle passes those to your policy
  and never acts on them, since a server that means harm would call itself
  harmless.
- **Sampling spends your tokens.** With the `sampling` option, a server can
  ask your engine for completions. The model is the one you named, a request
  that carries tools is refused, `max_tokens` caps what one request can ask
  for (4,096 when you set none), and the required `on_request` answers each
  request before the engine is called. The Claude CLI keeps no such cap, and
  it tells its model about the folder it runs in, so answer a server that you
  don't trust with another provider.
  Sampling is off until you configure it.
- **Credentials are arguments.** A header, an `auth_provider`, and a stdio
  server's `env` are all passed in by you. An auth failure names the server
  without its query string or any password
  written into its address.

What a tool returns is text that somebody else wrote, as a fetched page is.
[docs/mcp.md](./docs/mcp.md#asking-before-a-tool-runs) covers the gate in
full.

## Network agents (`fascicle/a2a`)

`serve_a2a` is a network server. It takes JSON-RPC over HTTP from any client
that can reach its port, and every message it accepts runs your flow, with
your tools and your model calls, on your bill.

- **It listens on `127.0.0.1` unless you say otherwise.** Nothing off the
  machine can connect until you set `host`, so reaching the network is a
  decision that somebody makes on purpose.
- **Without an `authenticate` hook, every caller is anonymous.** All of them
  share one set of tasks, so any caller can read, list, or cancel a task that
  another one started. With the hook, each caller's name scopes their own
  tasks. The card advertises `security_schemes` and `security_requirements` as
  you give them, and Fascicle checks nothing that the hook doesn't. Keep an
  agent with no hook on localhost, or behind something that authenticates.
- **Serving `workspace_tools` over A2A hands the machine to whoever can reach
  the port.** The same holds for any tool that touches files, runs commands,
  or reads a secret. Without an `authenticate` hook, anyone who can connect
  can make the model run those tools, so never serve them that way.
- **The limits are on by default.** The server answers 413 to a body over
  `max_body_bytes` (1 MiB), and it answers 429 to a new task past
  `max_drives` (8 at once). The JSON-RPC path takes only a body that says
  it's `application/json`. A web page can't send that to localhost without
  the browser asking first, so a page you happen to visit can't start tasks
  on an agent that's listening on your machine. A page that points a domain of
  its own at your machine gets a 403, because `serve_a2a` on a loopback
  address takes messages only for a loopback name or for the host of the
  card's `url`.
- **`a2a_step` keeps your headers on the origin you named.** Its `headers` go
  only to the origin of its `url`. A remote card that names another origin
  gets its requests without them, and so does a redirect to one, so your token
  stays with the host that you meant to trust.

[docs/a2a.md](./docs/a2a.md#callers-and-limits) covers the hook and the
limits in full.

## Supply-chain posture

Every dependency you add is attack surface, and an agent library that handles
credentials and can spawn a subprocess is a high-value target. The npm ecosystem
has seen the whole range of the threat: compromised maintainer accounts that
publish a malicious version, malicious `postinstall` or `preinstall` scripts that
run automatically on `npm install`, and typosquatted transitive dependencies.
Fascicle's architecture is deliberately shaped to keep both its own footprint and
yours small.

### What keeps the surface small

- **No direct runtime dependencies, and zero mandatory peers.** Fascicle's
  `package.json` declares no `dependencies` at all, and `ai`, `zod`, and every
  provider SDK are *optional peer* dependencies you install explicitly, so
  `pnpm add fascicle` alone pulls in no transitive tree of its own. You choose
  and audit what actually gets added.
- **Provider SDKs and the schema library are optional peers, loaded lazily.**
  Installing Fascicle does not drag in eight LLM SDKs or a schema library; you
  install only what you call, and each is imported on first use rather than at
  load time. Schemas accept any Standard Schema implementation, so the one you
  already use works without Fascicle naming it.
- **No install scripts.** Fascicle ships no `preinstall`, `install`, or
  `postinstall` hook, so the most common npm malware-execution path (code that runs
  automatically at install time) does not exist in this package.
- **A small, published artifact you can read.** The package publishes only `dist`,
  `README.md`, `CHANGELOG.md`, and `LICENSE`, as one package rather than a spread
  of separately publishable scoped packages. The diff you pin per release is small
  enough to review.
- **A separate dependency audit.** `pnpm check:security` runs
  `pnpm audit --audit-level=high`. It runs on dependency changes and weekly.
  Before publication the build job attaches its report for the release
  reviewer. If the registry can't be reached, the result is unverified.
  Transitive
  advisories are cleared by lifting the pin in `pnpm-workspace.yaml` `overrides`,
  never by widening the level.
- **Provenance-attested CI publishing with no long-lived npm credential
  anywhere.** Releases are published by CI via npm Trusted Publishing (OIDC): the
  registry trusts the release workflow's identity, minted per run, so no npm token
  exists to steal or rotate. This removes the steal-the-CI-token vector that has
  featured in several ecosystem compromises. The job that holds that identity runs
  none of the repo's dependencies: a separate job installs them, runs the gate and
  packs the tarball, and the publish job only publishes that tarball, with scripts
  off, so a compromised dev dependency can't mint the identity. The publish job
  pauses on a protected GitHub Environment (`npm-publish`) until a maintainer
  approves it, preserving the human gate that manual MFA-prompted publishing used
  to provide, and each release ships with a signed provenance attestation tying
  the tarball to this repository, commit, and workflow run.
- **Commitments that resist surface growth.** No plugin registry, no integrations
  arms race, no hosted service: fewer moving parts, and fewer packages that can be
  independently compromised.

### Honest residual risk: Fascicle is itself a dependency

Fascicle is a dependency like any other, so it is also a vector. The risks worth
naming plainly:

- **Single-maintainer key risk.** Fascicle is published by one maintainer, so a
  compromise of that account is the sharpest supply-chain risk to consumers, the
  same class of attack that has hit other agent frameworks. MFA reduces this risk;
  it does not remove it.
- **Provenance proves where a release was built, not that it is safe.** Every
  release from v0.9.0 on carries an attestation you can verify with
  `npm audit signatures` (or the provenance badge on npmjs.com), proving the
  tarball was built by this repository's publish workflow from a specific commit.
  It does not prove the source at that commit is benign; keep pinning exact
  versions you have reviewed. Releases published through the documented
  break-glass path (manual, when CI is unavailable) lack an attestation and are
  noted as such in the release.
- **Fascicle does not vouch for your other dependencies.** Vulnerabilities in `ai`,
  `zod` or another schema library, a provider SDK, or their transitive
  dependencies remain your audit surface. Fascicle avoids adding its own tree,
  but it cannot vet the peers you install
  alongside it.
- **Pre-1.0 support window.** Only the latest published minor receives security
  fixes (see the Supported versions section above); there is no back-porting.

For the subprocess trust boundary (`claude_cli` spawning the `claude` binary), see
the Subprocess and sandbox model section above; a compromise of the `claude` binary
itself is outside Fascicle's control.

## Out of scope

The following are not Fascicle vulnerabilities, though reports that show Fascicle
mishandling them are welcome:

- Vulnerabilities in a provider SDK, the `claude` binary, or a model endpoint
  itself.
- Secrets leaked by your own harness reading `process.env` and logging it.
- Prompt-injection of a model you call. Fascicle gives you the trajectory as an
  audit trail; deciding what a tool is allowed to do is your harness's job.
