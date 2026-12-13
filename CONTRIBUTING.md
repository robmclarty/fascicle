# Contributing

Fascicle is in an early, exploratory phase and I'm not accepting outside
contributions right now. I'm still figuring out the shape of the project,
and I want the freedom to make breaking changes without coordination.

Bug reports and feature ideas via GitHub Issues are welcome, but please
don't open pull requests; they'll be closed unmerged. This will likely
change as the project matures.

## Setting up

These steps get a fresh clone to the point where `pnpm check:all` can pass.

1. **Node 24.** `mise.toml` pins the Node major that CI runs, so `mise install`
   in the repo gets you the right one. Any other way of installing Node 24
   works too.
2. **pnpm.** The `packageManager` field in `package.json` names the pnpm
   version, and pnpm reads that field for itself. That's why `mise.toml`
   leaves pnpm out. Run `pnpm install` once you have it.
3. **A browser for the e2e slot.** `pnpm check:all` runs the viewer's
   Playwright tests in a real Chromium, and Playwright doesn't download one
   for you. Run `pnpm exec playwright install chromium` once, or that slot
   won't pass. `pnpm check` skips it, so you only need the browser for the
   final gate.
4. **A `.env` file, if you want one.** Copy `.env.example` to `.env`. It holds
   the `OPENROUTER_API_KEY` that a few examples read, and the optional search
   keys for `examples/web-research`. Git ignores `.env`, and nothing in
   `pnpm check` needs a key.
5. **`LOOKOUTS_CHECK`, if you have a lookouts tool.** `lookouts.yaml` lists the
   decisions in this repo that go stale over time, each with what it watches
   and how often. The repo ships no tool that reads it. The `lookouts` slot
   runs whatever command `LOOKOUTS_CHECK` holds, from the environment or from
   `.env`, and passes or fails as that command does. With the variable unset,
   the slot checks nothing and passes, which is what happens on a fresh clone
   and in CI.

## How the repo is laid out

Fascicle is one npm package, and all of its source lives under `src/`. Each
folder there is a module (`core`, `engine`, `composites`, `acp`, `web`, and
the rest), and each module has an `index.ts` barrel that's the only way in. A
barrel only imports and re-exports. The logic lives in the files beside it.

When one module uses another, it imports through an alias that starts with
`#`, such as `import { step } from '#core'`, and never through a relative path
like `../core/step.js`. The aliases point at the barrels and nothing else, so
a module can't reach past another module's front door, even by accident.

Two tools hold those lines. The ast-grep rules in `rules/` check the shape of
the code, and they're what stops `core` from importing an adapter, a provider
SDK from turning up outside `src/engine/providers/`, or a `process.env` read
from appearing anywhere but the few audited places that are allowed one.
`fallow.toml` adds a map of which module may import which, and an import that
the map doesn't list fails. Read both before you add an import that crosses
from one module into another. The apps under `examples/` are the only other
workspace members, and they import the published `fascicle` package the way
your app would.

## What done means

`pnpm check:all` decides when a change is done. If it exits 0, the change is
done, and if it doesn't, it isn't. It runs
[checkride](https://www.npmjs.com/package/checkride), which gives each check a
named slot and writes each tool's full output to `.check/`.

`pnpm check` runs every slot except the slow opt-in ones, and it's the command
you'll run over and over while you work. `pnpm check:all` adds those slots
back, and it's the one you run before you call a change done. When a run
fails, `pnpm check --digest` prints what each failing check said.
[AGENTS.md](./AGENTS.md) holds the whole contract, along with the narrower
commands for a tighter loop.

### The baseline

`checkride.baseline.json` holds the findings that were already there when the
gate went in. A slot that reports `N baselined (grandfathered)` still passes,
and only a finding that isn't in the baseline fails a run. That's what makes
the gate a ratchet. The debt that's already there is frozen, and new debt is
blocked. `.prose-health.json` does the same job for the shape of the prose in
`docs/`.

![A ratchet and pawl holding the baseline](./docs/images/ratchet.svg)

*The baseline works like a ratchet. Existing debt is frozen, new debt is blocked, and only a deliberate re-baseline in its own commit lifts the pawl.*

So don't run `checkride baseline` to make a failure go away. Re-baselining is
a deliberate act, done to record debt that's been paid down or to absorb a
change in how a tool fingerprints its findings, and it belongs in a commit of
its own that says why. A finding that your change brought in gets fixed, not
grandfathered.

## Running tests

`pnpm check` runs the default fast set against mocked providers, so it never
touches the network. `pnpm check:all` adds mutation testing, the packaging
gate, a walk through the course in `docs/learn/`, and the viewer's Playwright
e2e, and it's the final gate. A separate opt-in smoke suite under
`src/engine/__tests__/live/` exercises the real provider SDKs to catch
wire-format regressions the mocks can't see. It's skipped unless
`LIVE_TESTS=1` and the matching API key are set:

```bash
LIVE_TESTS=1 ANTHROPIC_API_KEY=... pnpm exec vitest run src/engine/__tests__/live
```

Per-provider keys, each block skipped independently when its key is absent:

- `ANTHROPIC_API_KEY` for anthropic
- `GOOGLE_GENERATIVE_AI_API_KEY` for google
- `OPENAI_API_KEY` for openai
- `OPENROUTER_API_KEY` for the two Claude 5.5 cases, which reach
  `anthropic/claude-sonnet-5.5` on both Anthropic transports through
  OpenRouter's Anthropic-compatible endpoint

A second opt-in file, `live_reasoning.test.ts`, checks that reasoning survives a
tool loop. It runs a three-step loop on OpenRouter, and on Claude through
OpenRouter's Anthropic-compatible endpoint, and prints one line per case that
says whether the reasoning streamed and whether it came back with the next
request. You don't need any key but `OPENROUTER_API_KEY`. A case where the model
doesn't reason before a tool call skips itself, because it hasn't exercised
anything, and each response stream lands under `research/live/`, which git
ignores. Run it before you change the reasoning path and again after, so you
can compare what it prints:

```bash
LIVE_TESTS=1 OPENROUTER_API_KEY=... pnpm exec vitest run src/engine/__tests__/live/live_reasoning.test.ts
```

A third, `live_cache.test.ts`, checks prompt caching. It runs a three-turn
tool loop on Claude with a system prompt over 4,096 tokens and asserts that
the first turn writes the cache, the next two read it, and no `cache_miss`
fires, then prints the hit ratio and the cost beside the same loop with
`cache: 'off'`. With `OPENROUTER_API_KEY` it runs the `anthropic` provider
through OpenRouter's Messages endpoint and the `openrouter` provider on its
native transport, and it also sends `cache: '5m'` to a model from another
vendor and prints whether OpenRouter ignored the field or refused it. With
`ANTHROPIC_API_KEY` it runs the `anthropic` case against the API directly.
A run costs a few cents. `LIVE_CACHE_MODEL`, `LIVE_CACHE_API_MODEL`, and
`LIVE_CACHE_OTHER_MODEL` pick the models, and `LIVE_CACHE_PIN` pins the
Claude runs on OpenRouter to one upstream if a turn lands somewhere else:

```bash
LIVE_TESTS=1 OPENROUTER_API_KEY=... pnpm exec vitest run src/engine/__tests__/live/live_cache.test.ts
```

A fourth, `claude_cli_sandbox.test.ts`, checks the `claude_code` sandbox on the
real `claude` binary. It runs on the subscription that Claude Code is logged
in to, from a temp directory outside the repo, so it needs no key, only Claude
Code 2.1.314 or later and `LIVE_CLAUDE_CLI=1` beside `LIVE_TESTS=1`. It makes
about a dozen calls on haiku and checks each confinement by its effect, never
by what the model says happened:

```bash
LIVE_TESTS=1 LIVE_CLAUDE_CLI=1 pnpm exec vitest run src/engine/__tests__/live/claude_cli_sandbox.test.ts
```

Rob
