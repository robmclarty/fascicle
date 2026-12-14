# When Fascicle Earns Its Place

Fascicle is a replaceable execution substrate. It is not a compulsory worldview, and it is not a badge that makes an architecture legitimate. You reach for it when a task has an execution concern that plain code makes you hand-roll, and you leave it out when that concern is absent. The rest of this page is the test for telling the two apart.

The short version: start from the simplest input and output contract that fits, write plain async functions by default, and promote a step to a Fascicle flow only when a concrete execution need earns the promotion. [blueprint.md](./blueprint.md#pick-the-right-tier-first) already names the three adoption tiers this page maps onto (engine only, orchestrated loop, composition-first). This page is about how to decide which one you are in, and when the answer is none of them.

## The Simplest Contract That Fits

Before you pick an orchestration implementation, name the contract it has to keep. Six things belong in it, and none of them mentions Fascicle:

- **Input.** The shape the caller hands in.
- **Output.** The shape the caller gets back.
- **Effects.** What the code may reach outside itself, such as a model, a database, or a file.
- **Authority.** What it may change. A step that returns a value decides nothing; a step that writes to a live system is a different contract.
- **Evidence.** What the call leaves behind so a person can inspect it later, such as a trajectory, a log line, or a stored artifact.
- **Failure.** What happens when the call cannot finish, and what the caller is expected to do about it.

Write the contract down, in your own module, as a type and a plain function. The contract is durable. Fascicle is one possible backend for it, and so is a direct call to the Vercel AI SDK, a local Ollama server, or a hand-written `fetch`. Because the contract names no backend, swapping the backend is a change in one file.

The trap is to read "simplest" as "smallest API" or "fewest files." That is the wrong measure. The contract is the smallest thing that is *honest* about its effects, its authority, and its evidence. A one-line wrapper that hides an unbounded tool loop, or a call that writes to production while claiming to be a pure function, is smaller and worse. Start with the smallest honest contract, then choose the least machinery that keeps it. The `Complete` port in [blueprint.md](./blueprint.md#pick-the-right-tier-first) is this idea at its smallest: one app-owned function type, the rest of the codebase depending on it, and Fascicle behind it.

## Plain Functions First

Most tasks want an ordinary async function. Reach for Fascicle's engine when you want what sits under a single model call and nothing more: provider portability, schema enforcement, retries, and cost accounting. That is adoption tier 1, and it looks like a small port.

```ts
import type { z } from 'zod';

export type AskInput = { system: string; prompt: string };
export type Ask = <T>(input: AskInput, schema: z.ZodType<T>) => Promise<T>;
```

The business logic takes `Ask` as a dependency and never imports `fascicle`. A model call becomes a leaf inside the function, the provider is one environment variable, and the rest of the program is plain code.

Tier 1 is underrated. A straight line of one or two fixed model calls behind a port reads better than a `sequence([step, model_call])` that exists only to name spans. When you cannot point at an execution concern the port hides, the port alone is enough.

## When a Flow Earns Its Keep

Promote a step into a Fascicle flow, meaning tier 2 or tier 3, when a real execution need shows up. The needs that qualify:

- **A topology worth seeing or resuming.** The task is more than one call, and the steps have to show in a trajectory, resume after a restart, or swap behind a shared type. A short, fixed sequence is none of these, and ordinary code reads it more clearly.
- **Cancellation and budgets.** A caller has to abort a run, cap its cost, or stop it after a deadline, and every step has to honor that.
- **Consistent usage and trajectories.** You want one place to read token counts, cost, and the span tree across every step, rather than a different shape at each call site.
- **Replay and checkpointing.** A run has to survive a restart, resume after a gate, or replay a recorded turn without reaching a provider.
- **Bounded loops and fan-out.** The work iterates, competes, or fans out per item, and you want a concurrency cap and a visible loop rather than a bare `Promise.all`.
- **Provider portability at the step level.** The flow moves between providers, or between transports, without a rewrite of the control flow.
- **Artifacts a person can inspect alone.** A reviewer, an auditor, or a later session has to read the topology and the evidence without running the flow.

One genuine need can be enough. A long-horizon loop that must resume after a crash earns `loop` plus `checkpoint` on its own, even when nothing else in the program wants composition. Resist a rigid "two or more needs" rule, because it turns a judgment into a tally and pushes people toward machinery they do not need. [blueprint.md](./blueprint.md#pick-the-right-tier-first) draws the line between the tiers, and [leaf-arm-spine.md](./leaf-arm-spine.md) names which primitive belongs at each layer once you are inside a flow.

## When Not to Use It

The honest list, and the one that keeps the rest credible:

- **One function would do.** A single call, or a short deterministic pipeline, is plain code. A flow adds a dependency and a vocabulary for no gain.
- **Two fixed calls in ordinary code.** A pair of `await` calls in a function is clearer than a two-node graph, and it does not force a union or a mutable closure through a data channel.
- **Wrapping a single function only for a span.** A "flow" whose only contribution is a named span is composition theater. [blueprint.md](./blueprint.md#pick-the-right-tier-first) calls this out, and the fix is to collapse it to the function.
- **Generalized abstractions for imaginary consumers.** A shared port, adapter, or plugin system justified only by callers you cannot name is an abstraction you pay for and never spend. A port that protects a real caller is not this, even when there is exactly one; the tier-1 port exists for exactly one consumer.
- **A flow or DSL harder than the function.** When the orchestration reads worse than the code it wraps, you have inverted the trade. The reader now has to learn a graph to find out what one function did.
- **Architectural legitimacy.** "We have a composition layer" is not a reason. A shape is legitimate when it carries the contract, not when it matches a diagram.

## Semantic Seams and Authority Seams

Two kinds of seam run through an agent, and they are not the same seam.

A **semantic seam** is a place where a model is the right tool, such as judging a draft, extracting fields, or proposing a patch. A model is non-deterministic and helpful here, and Fascicle's job is to carry the call, thread the abort, and record the evidence.

An **authority seam** is a place where a decision has to be deterministic and reviewable, such as whether a write is allowed, whether a budget is spent, or whether a run may proceed. This is code, and it stays code.

Fascicle carries execution and evidence up to the authority seam, and it never decides authority itself. Keep the authority seam in your own functions, pure and separately testable, and let the flow call into it. The tier-2 guard in [blueprint.md](./blueprint.md#pick-the-right-tier-first) is the shape to copy: the loop runs the phases, and a plain `gate` function decides. [`examples/change-triage/`](../examples/change-triage/) is the worked version of "a model proposes and code decides."

## A Decision Procedure

Work down this list, and stop at the first line that fits.

1. **Write the contract.** Name the input, output, effects, authority, evidence, and failure behavior, in your own module, with no Fascicle import.
2. **Try a plain async function.** When it keeps the contract and you can point at no execution concern the port hides, stop. Ship the function.
3. **Add the engine port (tier 1).** When you want provider portability, schema enforcement, retries, and cost under a model call, put Fascicle behind the port. The rest of the program is unchanged.
4. **Promote to a flow (tiers 2 and 3)** only when a need from [When a Flow Earns Its Keep](#when-a-flow-earns-its-keep) shows up. Pick the smallest tier that carries it, and pick it per subsystem rather than per project.
5. **Re-run the replacement test** (below) after the promotion. When plain functions plus the port are simpler and equally reliable on real runs, go back.

The same needs, mapped onto the tiers:

| Contract need | Plain code | Tier 1 (engine) | Tier 2 (loop) | Tier 3 (composition) |
| --- | --- | --- | --- | --- |
| One deterministic function | yes | | | |
| One or two model calls | | yes | | |
| Provider swap at one call site | | yes | | |
| Schema-validated model output | | yes | | |
| Iterative build / check / critique | | | yes | |
| Resume, abort, and cost caps on a loop | | | yes | |
| Branches, fan-out, or convergence | | | | yes |
| Swappable stages with a shared trajectory | | | | yes |

Read each row as "this is the least tier that carries the need," not "this need forbids the others."

## The Replacement Test

Ask one question of a working flow: if you replaced it with direct functions plus the small provider adapter, would the result be simpler and equally reliable on real runs?

Use the answer to steer new work and the next change to that subsystem. When the answer is yes, write the functions, and fold the flow back when you next touch it. The flow is carrying no execution concern that earns its vocabulary, and the direct version is cheaper to read, cheaper to test, and cheaper to change.

What this test is not:

- **A reason to rewrite a working flow for purity.** A flow that runs in production and holds its contract does not need to be reverted on principle. Rewriting working code is its own risk, and "plain code is simpler" is not a bug report. Change it when you change the subsystem, not to make a point.
- **A vote against the port.** The small provider adapter stays in both versions, because provider portability and schema enforcement are real concerns even in plain code. The test is about the orchestration layer above the port, not the port itself.

## A Port You Own

The contract lives in your code, not in Fascicle's. The smallest useful version names the input, the output, and the schema, and leaves Fascicle entirely behind the port:

```ts
import { model_step, run } from 'fascicle';
import type { Engine } from 'fascicle';
import type { z } from 'zod';

// Input: the role's system prompt and the caller's message.
export type AskInput = { id: string; system: string; prompt: string };
// Output: the schema-validated value. Effects: one model call. Authority: none.
// Evidence: the trajectory `run` records. Failure: throws, for the caller to handle.
export type Ask = <T>(input: AskInput, schema: z.ZodType<T>) => Promise<T>;

export const make_ask =
  (engine: Engine): Ask =>
  async <T>({ id, system, prompt }: AskInput, schema: z.ZodType<T>): Promise<T> => {
    const call = model_step<T>({ engine, id, system, schema });
    return run(call, prompt);
  };
```

This is the tier-1 port from [blueprint.md](./blueprint.md#pick-the-right-tier-first) with the six contract terms written beside it. The caller depends on `Ask`, the contract is a type you can test against a stub, and the day you want a flow instead, only `make_ask` changes. Nothing in the business logic names Fascicle.

## The Least Machinery That Preserves the Contract

The engineer's job is not to use the least machinery full stop. It is to use the least machinery that preserves the contract and its evidence. Those two goals point the same way most of the time, and they part company exactly when an execution concern is real: a run that has to survive a restart, a loop that has to honor a cost cap, a trajectory an auditor has to read. In those cases the extra machinery is the point, and dropping it would break the contract it was there to keep.

So the test is not "how little can I build." It is "what is the smallest thing that keeps the input, the output, the effects, the authority, the evidence, and the failure behavior I named." Fascicle is one answer to that question, and often not the smallest one. When plain code is the smaller answer, use it, and count that honesty as a feature.

## See Also

- [blueprint.md](./blueprint.md) names the three adoption tiers and the anti-patterns, including composition theater
- [leaf-arm-spine.md](./leaf-arm-spine.md) names the leaf, arm, and spine layers and which primitive belongs at each
- [adoption-decision.md](./adoption-decision.md) weighs whether to adopt Fascicle at all, against the AI SDK and its neighbors
- [concepts.md](./concepts.md) covers steps as values, trajectories, and cancellation
