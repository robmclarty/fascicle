# Spec for Reliable Execution

**Release checklist against v0.22.0 (`982f97f`).** The five regressions below
now have tests. Read [how to upgrade the store](./durable-runs.md) before
starting a worker. The [roadmap](./roadmap.md) tracks what has shipped.

## How to Run the Checks

Run `pnpm check:all --digest` from the root. It builds the package and checks
the [inventory](./compatibility.md). To rehearse a release, run
`npm pack --ignore-scripts` and pass the resulting filename to
`node scripts/check-tarball.mjs <filename> --release`. The script unpacks
the tarball in a temporary project and writes `.check/release.json`.

Run `node bench/reliability.mjs 1800` after the build for a half hour of
samples. Leave off the number for just the three short passes. The
[scheduled workflow](../.github/workflows/reliability.yaml) saves the samples
weekly. To repeat a nightly failure, set `FASCICLE_MODEL_SEED` to the seed
in the failure and run `pnpm exec vitest run test/integration/durable_model.test.ts`.

The weekly job reads `FASCICLE_PROBES` as a private JSON object. Each key
names a provider and transport, e.g., `lmstudio/native`. Set `model`, `runtime`,
the provider's `init` options and a budget of 1 to 8 `turns` per entry.
You can set `temperature` if the model takes one. The schema check reports
whether the answer validated. For a transport that supports structured
output, the script also checks whether the request carried a schema and
the response validated. The service can still ignore the schema.
Set `spend_cap_confirmed` to true only after limiting spend at the service.
The [script](../scripts/live-matrix.mjs) limits requests and output. It
can't enforce a dollar limit. The weekly report in `.check/live.json` includes
the last success for each feature when the previous results are in the cache.
The release job compares defaults with the previous tag. It runs the probes
for each changed default and stops if a supported feature fails or remains
unverified. A model without a price can leave cost unverified. The external
adapter needs its own live test. A run without configuration verifies no services.

## What Went Wrong

Say you ask someone to approve a draft. They read draft B, click approve, and
your app publishes draft A. Both drafts came from the same step in the same
run. Which one did the person approve?

We can make this happen with `durable`, `gate`, and SQLite. The first worker
takes too long to write A. A second worker takes over and shows B to the
approver. The first worker wakes up and writes A to the checkpoint. It loses
the race to update the run record and reports `busy`, but by then it has
changed what the approval means.

All five cases below ran against the built package. The regular suite passed
on the same revision, including 6,998 tests and a mutation score of 93.39%.
Each case puts two or more features together. Each fix needs a test that
puts them together the same way.

| Case | What the caller does | What v0.22.0 does | What the test should require |
| --- | --- | --- | --- |
| R1 | Approves B after a lease changes hands | Returns A | Returns B while the saved result is intact, otherwise fails |
| R2 | Supplies a schema and a successful `ends_turn` tool that emits no text | Calls the tool twice and fails validation | Makes one request, executes once and reports the invalid answer |
| R3 | Aborts an operation inside `fallback` | Starts the backup and resolves | Rejects and never starts the backup |
| R4 | Sends a string to a boolean `suspend` inside `fallback` | Completes through the backup | Refuses the answer and keeps waiting |
| R5 | Passes `NaN` as both loop limits | Makes 13 requests and runs 24 tools before the fixture stops | Rejects before the first request |

## Order of Work

1. **Block the next release on R1 through R5.** Land each regression test with
   its fix. Start with R1 because the result can look correct to the caller.
   R2 and R5 share the engine. R3 and R4 share the rules for handling errors.
   Each pair can proceed independently of the store work.
2. **Before publishing those fixes**, ship the migration instructions, the
   example of a crash during a side effect, and the release checks below.
   Treat changes to previously accepted inputs and error handling as breaking
   changes. Give them a minor release while Fascicle is pre-1.0.
3. **Before 1.0**, publish the compatibility and performance results, assign
   each export a stability level, and run the longer tests that follow. Keep
   the small, deterministic versions in the regular suite from the first fix.

The work keeps `Step`, the public provider contracts, and the package's
optional peers. An app still owns the work it does in another system. The
[crash example](#when-the-app-posts-a-comment) explains where that matters.

## R1. Keep the Result That Was Approved

### How to Reproduce the Race

Use the [memory store](../src/adapters/memory_store.ts) with a clock the test
controls. Start a run whose `gate` wraps a named step. Hold the first call
inside that step with a promise. Advance the clock past the lease and start the
same run again. Let the second call return B and check its suspended payload.
Release the first call with A. Check that it reports `busy`, that `get` still
shows B, and that a fresh driver resumes with B.

Repeat with two connections to one SQLite file. Hold the first process past
its lease while the second drives the run. Coordinate the workers with
messages and check the takeover before releasing the first. A slow CI machine
mustn't decide who wins.

### What the Store Has to Protect

The [driver](../src/core/durable.ts) checks the revision of the run record.
The [checkpoint](../src/core/checkpoint.ts) calls `store.set` on a separate
key. Even a lease check just before that call leaves time for another worker
to take over between the check and the write.

Use the run record as the one place that decides which values a replay can
see. This works with the single-key compare-and-set operation that all four
durable stores already implement.

1. When a drive takes over, have it claim a new revision of the record before
   it runs a step. Identify the drive by the run's nonce, the writer and the
   revision it owns. A delivery can still change the inbox without changing
   that revision.
2. Give the flow a checkpoint store that writes each value under a fresh key
   within the run's nonce. Create it conditionally and never replace it.
   Use a reserved prefix in the run scope, where the driver already has
   `set_if`. Nested scopes needn't implement that method.
   The run record maps each logical key, including its scope, to the saved
   value's key and digest. Keep the values themselves out of the record.
3. Publish a new mapping with the same conditional write that protects the
   run. Serialize updates from parallel steps in one drive. Preserve inbox
   deliveries on a retry. If another drive advanced the revision, stop the
   old drive. It must never retry as the new owner. A checkpoint succeeds
   only after its mapping lands, so a crash after that point preserves it.
4. When the [gate](../src/composites/gate.ts) prepares its view, retain the
   reference to the raw result it actually read. Save that reference and the
   payload together in the conditional write that suspends the run. Keep the
   reference for that gate across subsequent gates, failures and replays.
   A later lookup by logical key alone could give you another draft.
5. On resume, read the exact saved value and check its digest before passing
   it on. Use the same JSON representation to write and check it. A missing,
   unreadable or changed value raises `gate_result_error` before any following
   step runs. Keep the decision for a retry after a transient read error.
   Never buy a replacement draft on resume.

Keep the gate's `format` function free to show a summary. Two drafts can share
a summary, so comparing the two views can't establish which one was approved.
If a gate supplies its own store, copy the raw result into the durable store
before showing it and bind the approval to that copy. Document the extra
copy and its retention. A gate outside a durable run keeps its current
store contract. A plain `suspend` still leaves the app in charge of how it
reproduces its input.

Keep this machinery behind the runner and its store interface. Preserve
scoped reads, deletes and clears. A removed mapping stays removed on replay.
Preserve the ordinary checkpoint policies for cache failures. Loss of
ownership must stop the drive even when a cache would otherwise ignore a
failed write. A late write may leave an unused value. It must never become
visible to another drive or a new run with the same id.

### Existing Runs and Rollback

- Introduce record format 3. Preserve the input, nonce, inbox order, old
  inbox lookup, deadlines, flow fingerprint and consumed answers when
  importing formats 1 and 2. Keep existing checkpoints readable during the
  move. Test a crash on either side of the conditional migration write.
- An older record can't prove which raw value produced a formatted view.
  Refuse to resume an old approval without that proof. Give the operator the
  run id, gate id and instructions to reconcile external work and ask for a
  fresh approval under a new run id. If a drive can't tell whether an old
  answer concerned a `gate`, stop for reconciliation. Preserve completed
  outputs and test a plain `suspend` that can migrate safely.
- Stop old workers and take a backup before the first new write. An old
  driver can mistake an unknown format for an absent run. Make the new
  driver reject unknown or damaged records even on `start`. Test that the
  bytes stay unchanged. Roll back before migration or restore the backup
  with workers stopped and reconcile any intervening effects first.
- Clear the run's values on deletion. Test deletion followed by reuse of the
  id while a stale write is in flight. Document how to reclaim orphaned
  values after all old workers stop, including on stores that can't list
  individual keys. Measure record growth and writes per checkpoint.

### How to Know It Works

Run the race over memory with both kinds of versions, SQLite, the filesystem
and the object store with a controlled client. Delay the value write and the
conditional write separately. Repeat with identical formatted views, a
second gate, a concurrent inbox delivery, a failed save, a missing value and
a restart. Run the equivalent test with a hand-built `checkpoint` followed by
`suspend` to verify that a stale write can't replace B. Include a test where
two parallel checkpoints succeed and both survive the next resume.

## R2. Stop After a Terminal Tool

The [tool loop](../src/engine/tool_loop.ts) knows why it stopped. By the time
[generate](../src/engine/generate.ts) checks the schema, a successful terminal
call looks just like an ordinary text answer with `finish_reason: 'stop'`.

Carry the reason across that boundary in a private discriminated union.
Keep the public finish reasons. Give one function the job of deciding which
transitions are legal and make TypeScript check every case.

Keep the provider request and retry policy in the engine's turn code.
Let the tool loop decide which calls ran and why it stopped. Move the
decision about schema repair into a small module that takes that outcome
and the remaining budgets. Test its transitions without a provider. Keep
the tests through `generate` as well, since a caller can still lose the
reason while passing it between modules.

| What ended the loop | Without a schema | With a schema |
| --- | --- | --- |
| Ordinary answer | Return the text | Validate the text and repair within both budgets |
| Successful terminal call | Return the usual result | Validate the text once, return the parsed value or throw `schema_validation_error` |
| Incomplete answer | Preserve its finish reason | Throw `incomplete_generation_error` |
| Abort or thrown error | Propagate it | Propagate it |

Keep the [existing batch order](../src/engine/__tests__/tool_loop.test.ts).
A terminal call ends further model turns. Other calls already kept in that
batch still run in order, subject to cancellation and the usual error policy.
Document this beside `ends_turn` and in the cookbook. An app that wants the
tool's return value reads its call record. A schema checks the model's text.
Warn callers that retrying the whole step can repeat the tool even when
validation was the only thing that failed.

Test native and AI SDK transports with stubbed replies, with and without a
chunk consumer. Count provider requests, tool executions, results in the
trajectory and final stream events. Cover empty, invalid and valid text,
a salvaged call, a terminal call first in a batch and a last-step finish.
Prove that denied, invalid, dropped and throwing calls retain their existing
policies. Ordinary repair still shares the limits and usage of the first
turn. The external adapter owns its own loop.

## R3. Check Cancellation Before Starting More Work

Pass `ctx.abort` into a timer from `node:timers/promises` in the primary step
of [fallback](../src/core/fallback.ts). Abort the caller's controller after
the timer starts. Node rejects with its own error. Checking the class of that
error alone lets the backup run.

Check the signal in the catch path before calling `when`, before `handoff`
and again before dispatch. Use the runner's `throw_if_aborted` to preserve
the caller's reason. Apply the same rule wherever a composer chooses another
child after an await or a failure. Audit retry, branch, loop, map, parallel,
checkpoint misses and the composites that catch errors. Keep cleanup running.

Assert that the predicates, handoff and backup receive zero calls on parent
abort, the run rejects and the trajectory ends as aborted. Repeat with a
custom error, a default abort, cancellation from a callback and cancellation
while a store read waits. A local timeout of the primary with a live parent
can still take the backup. A running step that ignores its signal can still
finish. Document that limit in [concepts](./concepts.md).

## R4. Let the Person Correct a Bad Answer

The [driver](../src/core/durable.ts) can put a run back at its gate only if
the validation error reaches it. Treat `resume_validation_error` as control
flow in the [shared classifier](../src/core/errors.ts). Preserve the gate id,
issues and path. Check that `fallback`, `retry`, a settling `map` and any
composite that collects errors pass it through. A sibling suspension mustn't
hide the refusal of the answer the driver is processing.

Start with a gate that accepts a boolean. Send the string `"false"`. Assert
that the caller sees the typed error, the gate keeps its payload and original
deadline, and only the rejected answer disappears. No backup, retry, new
notification or following step runs. Restart the driver and send the boolean
`false`. The gate's `combine` receives it once in this drive. Check that an
answer queued for a later gate survives. Test a busy delivery where the
worker holding the lease is the one that sees the error.

Explain the change in [human approval](./human-in-the-loop.md). Apps that
accept several forms of an answer can express that in the schema. A valid
rejection belongs in `combine`. Ordinary application errors still follow
the caller's recovery policy.

## R5. Reject Limits That Can't Limit Anything

`Number(process.env.MAX_STEPS)` returns `NaN` when the variable is missing.
Every comparison that should stop the loop then returns false. In the test,
the provider volunteers to stop on turn 13 so a regression can't hang CI.

Use the same validation functions in [engine construction](../src/engine/create_engine.ts)
and [generation](../src/engine/generate.ts). Check supplied defaults,
including `defaults.retry_policy` and the legacy `default_retry`, at
construction. Check call overrides and resolved
values before starting provider work, even when the caller supplies no tools.
Preserve documented precedence and omission rules.

| Setting | Accepted values when supplied |
| --- | --- |
| `max_steps`, `default_max_steps`, `max_tool_calls_per_step`, `retry.max_attempts` | Positive safe integers |
| `schema_repair_attempts`, `tool_call_repair_attempts` | Nonnegative safe integers, with zero disabling repair |
| `turn_timeout_ms` | Whole milliseconds from 1 through 2,147,483,647 |
| `retry.initial_delay_ms`, `retry.max_delay_ms` | Whole milliseconds from 0 through 2,147,483,647 |

Throw `engine_config_error` with the option path, value and accepted range.
Test each setting separately with zero, one, a fraction, a negative number,
both infinities, `NaN`, the upper bound and the first value above it. Exercise
engine defaults and call overrides. Count calls to the provider, tool and
approval handler. All three counts stay zero for a bad setting. Check the
default ten turns, the last allowed turn and read-only exemptions. Record
the rules in [configuration](./configuration.md).

## When the App Posts a Comment

Suppose the server accepts your comment and your process dies before saving
the reply. When the next process starts, how does it know whether to post it
again? The run store can't answer that question on its own.

Add this failure to the [durable example](../examples/durable-runs/main.ts).
Have a fake comment service keep its own records across two drivers. Give
each intended post a key derived from a job id that the app saves in the
input, the operation name and the intended item or revision. Use a new job id
for a new job, even when you reuse a run id. Keep the same key on every retry
of one post. A fresh span or attempt id changes on replay.

Have the service save the key, the content digest and its receipt together.
Crash the worker after that save. On replay, ask the service for the receipt
or repeat an idempotent request with the same key. Refuse changed content
under that key. Assert two attempts, one visible comment and the original
receipt. If the service supports neither operation, stop for reconciliation
when the outcome is uncertain. Demonstrate that path too.

Put this table beside the first durable example in the [README](../README.md)
and explain the limits in [durable runs](./durable-runs.md).

| What the app relies on | What it can count on |
| --- | --- |
| Run record | Only a writer with the expected version can replace it. A stalled worker can still be running. |
| Checkpoint | Replay can use a saved result. The work before the save can run again. |
| Gate | A durable approval refers to one saved result. A free-form `suspend` relies on the app to reproduce its input. |
| Duplicate event | The first accepted answer for a gate wins within that run. A later delivery can drive a failed run again. |
| External side effect | Plan for at-least-once execution on replay. A service that recognizes the operation key can prevent duplicate effects. |

## Testing Features Together

Keep the five short reproductions in the suites beside the code they exercise.
Keep the [worker tests](../test/integration/durable_recovery.test.ts) with
the integration tests since they use several adapters. Use public imports in a
second smoke test against the packed release. A clean project on Node 24
must type-check and run the introductory sequence and a native call with
stubbed HTTP and no optional peers.

Build a small reference model with plain data for the run, owner, committed
values, pending answers, decisions and receipts. Generate sequences of starts,
resumes, duplicate events, clock advances, crashes, failed reads and writes,
takeovers, restarts, deletes and id reuse. Include a write that succeeds even
though its caller sees an error. Compare the driver with the model after
each operation.

- A stale worker can never change a committed approval or a new run.
- A refused answer leaves the same question open. An accepted answer can't
  be replaced by a duplicate. Inbox entries for other gates survive.
- A completed run keeps its output until deletion. A restart can recover
  every acknowledged write. An expired lease lets another worker proceed.

Use a separate scripted provider to vary cancellation, terminal calls and
repair within one generation. Cancellation prevents new work. A terminal
success prevents another provider turn. Each accepted budget bounds the
operations it counts.

Run fixed seeds on every pull request and rotate seeds in a nightly job.
Print the seed and the shortest failing sequence the test can reproduce.
Keep each confirmed failure as a small deterministic regression. Use the
[store conformance tests](../src/testing/) for the common store operations.
Run the races against a real bucket before claiming support for that service.

## What Has to Pass Before Publishing

### Verify the Commit and Package Together

Keep the fast pull request checks in [CI](../.github/workflows/ci.yaml).
In the build job of the [publish workflow](../.github/workflows/publish.yaml),
install the locked dependencies and Chromium, then run every check but
`security` and `mutation` on the exact commit being released. This includes the
viewer in a browser, the course, the build and package checks. Remove duplicate
build steps. Pack that build once and use the tarball for the clean project
test.

Run `pnpm check:all` on your own machine before you push the tag. That's where
mutation testing happens, and where the viewer's screenshots are compared. The
publish job would have to test every mutant from scratch, which takes about
five hours on a GitHub runner, and GitHub stops a job at six.

Record the commit, package version, tarball digest, check results and skipped
checks together. Keep the existing separation between building and publishing.
The publish job verifies the digest and publishes the same artifact. A failed
required check, a missing report, a different commit or a changed artifact
prevents publication. Test those cases in a dry run that stops before npm.
Show that a changed lesson or a failing browser test blocks the release.

Run `pnpm check:security` separately on dependency changes, weekly and before
a release. Attach the result for review and flag unavailable reports as
unverified. Keep the existing policy for handling advisories separate from
the offline suite. Report which lookouts actually ran.

### Know Which Providers Have Been Tried

Build the capability and default transport tables from one inventory checked
against the provider registry. Give each provider and transport pair a row,
including the external adapter. Add the model id, service or runtime version
when available, date, commit and link to evidence for each live result.

Exercise ordinary text, streaming, image input, schema output, a tool and
its follow-up, cancellation, reasoning, usage and cost where supported.
Use a small fixed prompt, a harmless local tool, bounded output and a spend
limit. Run the [live tests](../src/engine/__tests__/live/) weekly on configured
hosts and before changing a transport default. Report pass, fail, unsupported
and unverified separately for each capability. A missing key, runtime or
budget leaves the case unverified. Keep the last success and the latest
attempt visible together. Never count fixture coverage as a live result.

Require a passing live check of the affected features on the candidate
commit before changing a default. Start with the four native defaults in
v0.22.0, including images and structured output on LM Studio. Check that
the external adapter describes which policies it owns. Fix the contradictory
defaults in [the adoption guide](./adoption-decision.md) and the description
of the three kinds in [providers](./providers.md). Make CI fail when the
generated tables differ from the checked-in copies.

## Before 1.0

### Which APIs Can an App Depend On?

Publish an inventory of the root exports and each subpath. Start with these
proposed levels. Classify individual exports when one subpath mixes levels.

| Level | First candidates | What a change requires |
| --- | --- | --- |
| Stable | `Step`, `run`, ordinary composition | A deprecation period and migration guide before a breaking release |
| Stabilizing | Engine, provider contracts, durable runs and stores | A compatibility test and a migration note for each breaking change |
| Experimental | Advanced composites and evolving integrations | An explicit label and a changelog entry when the contract changes |

Check the list against the built declarations in CI. Compare each release
with its predecessor using small consumer projects. Include saved runs and
trajectory readers as well as TypeScript imports. Test that an unclassified
export fails the check. Document how long a deprecated API stays available
before promoting any export to stable.

### How Much Does It Cost to Run?

Add a repeatable benchmark under [bench](../bench/). Use a stub engine so
provider latency doesn't hide the cost of the library. Record the commit,
Node version, machine, input sizes, concurrency and commands. Compare the
release candidate and the previous tag on the same machine.

- Run a sequence, a bounded map and a streaming run with a slow reader.
  Measure throughput, median and 95th percentile latency, peak memory and
  dropped events.
- Run 1, 10 and 100 checkpoints per job with 1 and 16 workers. Measure store
  calls, bytes written, record size, time to resume and conflicts. Include
  unrelated jobs and several workers competing for one job.
- Repeat start, abort, resume and delete for 30 minutes. Sample memory, open
  handles, outstanding leases and leftover values after each batch drains.
  Investigate growth that continues after warmup. Check that workers exit
  and that a deleted run can't be read back.

Publish the raw samples and the commands. Run each comparison three times
and report the spread. Set regression thresholds from repeated measurements
on a fixed runner. Review the cost of R1 before shipping it, even if the
longer benchmark suite comes later.

### Benchmark Results for 0.23.0

I built v0.22.1 (`08e5a0c`) and the working tree on the same Apple M1 Pro
with Node 24.24.0. I ran `node bench/reliability.mjs` on the tag and
`node bench/reliability.mjs 1800` on the working tree. Both commands start
with three passes. Here are the ranges in milliseconds from those passes.
The [tag samples](../bench/results/v0.22.1.jsonl) and
[working tree samples](../bench/results/candidate.jsonl) include the
individual times, the 95th percentiles and the store counts.

| What I timed | v0.22.1 | Working tree |
| --- | --- | --- |
| Median for three steps in sequence | 0.006 to 0.019 | 0.006 to 0.016 |
| Median for 32 items with four workers | 0.085 to 0.191 | 0.090 to 0.173 |
| Median for a slow reader of the same map | 2.236 to 2.666 | 2.049 to 2.381 |
| Start 16 jobs with 100 checkpoints each | 130.47 to 138.70 | 124.53 to 131.23 |
| Resume those 16 jobs | 16.57 to 18.53 | 15.23 to 20.25 |

The ranges overlap in every case. I wouldn't set a timing limit from
three passes on a shared machine. The counts are easier to compare. Every
batch made the same number of reads, writes and claims on both builds
and wrote the same number of bytes. Neither reader dropped an event.
When 16 workers started the same job, one got to the gate and the other
15 reported `busy`.

The half-hour run completed 14,213 batches of 16 jobs. After each batch
the store held no leases and no values. I averaged the samples over five
minutes at a time. The heap used 33 MiB in the first interval and 35 MiB
in each of the other five, rounded to the nearest MiB.

I also compiled the same TypeScript consumer against both builds. One
process saved a draft at a gate in SQLite and exited. A second process
running the other build approved it. I switched the builds and repeated
the test. Each pair made the draft once, returned the same result on a
duplicate answer and read all 35 trajectory events with both readers.
Both builds use format 3. Follow the [upgrade instructions](./durable-runs.md#upgrading-the-run-store)
if your records are older.

### Keeping the Checks Useful

For each release, report time per check, which checks found defects, which
failed intermittently and what needed a human decision. Compare cold and
incremental mutation runs. Track how close the slowest check comes to its
timeout. Keep the coverage and mutation floors. Spend the next round of
test work on failures that cross component boundaries.

## Sign-Off

The release owner links each R1 through R5 regression to its fix and records
the failing result on v0.22.0 and the passing result on the candidate. The
release notes include the store upgrade and rollback rehearsal, the changes
to error handling, the side effect example and the package report. List
unverified services by name. Keep the longer work on the roadmap until the
compatibility inventory, live results and performance reports are available.
