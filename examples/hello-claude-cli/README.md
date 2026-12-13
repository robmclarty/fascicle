# hello-claude-cli

The smallest flow that talks to a real model. It sends one prompt to `sonnet`
through the `claude_cli` provider, which runs the `claude` command that you
already have, and prints the reply.

![Terminal output of the hello-claude-cli example](./screenshot.png)

## What It Teaches

Use this when you have a Claude subscription and want to see a model answer a
flow before you set up any API key.

The `claude_cli` provider starts the `claude` command and uses the login that
the command already has. Under `auth_mode: 'oauth'`, the command inherits your
whole environment, which is how it finds that login (`inherit_env: false` opts
out). The engine's `defaults` fill in the provider, the model, and a system
prompt that asks for one short sentence, so `model_call({ engine })` needs
nothing else. A second step keeps only the reply's text.

## What You Need

A Claude subscription, with the `claude` command on your PATH and
`claude auth login` already run. No API key is needed. Without a subscription,
try [ollama-chat](../ollama-chat/) for a model on your own machine, or
[tool-loop](../tool-loop/), which needs an OpenRouter key.

## Flow

```text
sequence    ask claude once, then keep the reply text
├─ step     one claude_cli call, model and system from defaults
└─ extract  keep the reply text, or its JSON when not a string
```

## How to Run

```bash
pnpm exec tsx examples/hello-claude-cli/main.ts
pnpm exec tsx examples/hello-claude-cli/main.ts "your prompt here"
```

## What You'll See

The prompt and the model's one-sentence reply. Without a prompt on the command
line, it says hello to Fascicle.

## Read Next

- [docs/cli.md](../../docs/cli.md) is the guide to the `claude_cli` provider:
  its config, what it forwards to the command, and its sandbox.
- [docs/providers.md](../../docs/providers.md) covers the other providers, for
  when you want an API key or a local model instead.
- [hello-claude-cli-lisp](../hello-claude-cli-lisp/) is this same program,
  written in a style close to Lisp.
- [Lesson 6, Going Live](../../docs/learn/06-going-live.md) takes a flow from a
  stub to a real provider.
