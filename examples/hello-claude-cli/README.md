# hello-claude-cli

**What it teaches:** how to call a real model through the `claude_cli` provider, which runs the `claude` command you already have.

**Use this when** you have a Claude subscription and want the smallest harness that talks to a model.

![Terminal output of the hello-claude-cli example](./screenshot.png)

The `claude_cli` provider starts the `claude` command and uses the login that command already has. Under `auth_mode: 'oauth'` the subprocess inherits your environment (opt out with `inherit_env: false`). Engine-level `defaults` fill in `model` and `system`, so `model_call({ engine })` needs no extra parameters.

## What You Need

A Claude subscription, with the `claude` command on your PATH and `claude auth login` already run. No API key is needed. Without a subscription, try [ollama-chat](../ollama-chat/) (a model on your own machine) or [tool-loop](../tool-loop/) (needs an OpenRouter key).

## Flow

```text
sequence    ask claude once, then keep the reply text
├─ step     one claude_cli call, model and system from defaults
└─ extract  keep the reply text, or its JSON when not a string
```

## Run

```bash
pnpm exec tsx examples/hello-claude-cli/main.ts
pnpm exec tsx examples/hello-claude-cli/main.ts "your prompt here"
```

## Read Next

- [Providers](../../docs/providers.md): the `claude_cli` provider and the others.
- [Lesson 6: Going Live](../../docs/learn/06-going-live.md).
