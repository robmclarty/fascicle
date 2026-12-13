# improve

**What it teaches:** a bounded self-improvement loop. Each round proposes a change, scores it, and keeps going until the score stops improving.

**Use this when** you want a loop that improves something on its own, and you need to see how to stop one.

![Terminal output of the improve example](./screenshot.png)

The toy problem optimizes one integer toward a fixed target. The propose step walks `parent + 1` each round. The score step rewards nearness to the target with `-(value - 7)^2`, which is zero at the target. Once the score stops improving for two rounds in a row, plateau detection ends the run. A run also stops after 12 rounds at most.

Every step is pure TypeScript, so there is no engine, no network, and no model call.

## What You Need

Nothing.

## Flow

This tree keeps one row per composite. `describe` prints the full tree, including the `scope`, `stash`, and `use` steps that hold state between rounds, and this page leaves those out.

```text
improve                  compose: stop on 2 flat rounds, or 12 max
└─ scope                 hold the state for the whole run
   ├─ seed               start at 0, scored -49
   ├─ loop               one round per pass, until the guard stops it
   │  ├─ scope           the round: snapshot the state, then run the round
   │  │  └─ improve_round  compose: propose a value, then score it
   │  └─ guard           improve_guard: stop on a plateau or the round limit
   └─ improve_stop       step
```

## Run

```bash
pnpm exec tsx examples/improve/main.ts
```

## Read Next

- [Advanced composition](../../docs/advanced-composition.md): `improve` and `learn`, the self-improvement pair.
- [Lesson 9: Many Ways to Think](../../docs/learn/09-many-ways-to-think.md).
