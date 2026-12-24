# Durable Runs

A durable run is a run that Fascicle saves in a store as it goes, so it doesn't
depend on the process that started it. The run can stop at a gate, wait for an
answer, and carry on later in a different process, whether that answer comes
from a person, a webhook, or a timer. The process that started it can exit, crash,
or be replaced by a deploy in the meantime, and nothing is lost.

[Human-in-the-Loop](./human-in-the-loop.md) covers the gates themselves
(`suspend` and `gate`). This page covers keeping the run that waits at one.

## When You Need One

You need a durable run when the run has to outlast the process that started it.
That happens in three common ways:

- **It waits a long time.** A person can take days to approve a draft, and
  your server will probably restart before they do.
- **It has to survive a restart.** A deploy, a crash, or a scaled-down
  container ends the process, and the run has to pick up again afterwards.
- **It moves between processes or machines.** A short-lived function (a
  serverless handler, say) gets each event in a fresh invocation. In a fleet of
  web servers, the webhook that answers a gate can land on a different host
  from the one that started the run.

When the process that suspended a run is still around to answer it, you don't
need any of this. `run.until_suspended` hands you a `resume` function, and you
call it when the decision comes in. The catch is that `resume` is a closure (a
function that holds its state in memory), so it disappears with the process.
A review bot that waits on CI, a job that hands work to a container, or
anything that runs in a short-lived function gets each event in a fresh
invocation, and by then the closure that could have resumed the run is long
gone.

## Starting and Resuming a Run

With `durable`, you keep the run in a store instead. It saves three things
under one scope per run id: the run's input, the resume data that its gates
have taken, and where it stopped. When an event lands, you hand it to the run,
and the driver (the part of `durable` that runs your flow) runs the flow again
from the input. Replay and checkpoints work the same way they do with
`run.until_suspended`.

<!-- snippet: check -->
```ts
import { durable, sequence, step, suspend } from 'fascicle';
import { filesystem_store } from 'fascicle/adapters';
import { z } from 'zod';

type Gathered = { pr: number; diff: string };

const review = sequence([
  step('gather', ({ pr }: { pr: number }): Gathered => ({ pr, diff: `diff of #${pr}` })),
  suspend({
    id: 'ci',
    deadline_ms: 60 * 60 * 1000,
    on: () => {
      // The push already started CI, so there's nobody to notify.
    },
    resume_schema: z.object({ green: z.boolean(), timed_out: z.boolean().optional() }),
    combine: (gathered: Gathered, ci) =>
      ci.green ? `review of the ${gathered.diff}` : `hold #${gathered.pr}`,
  }),
]);

const runs = durable({ store: filesystem_store({ root_dir: '.fascicle/runs' }) });

// A pull request opened.
export async function on_opened(pr: number): Promise<void> {
  const outcome = await runs.start(`pr-${pr}`, review, { pr });
  if (outcome.kind === 'suspended' && outcome.deadline_at !== undefined) {
    // Schedule on_ci(pr, { green: false, timed_out: true }) for deadline_at.
  }
}

// CI reported, or the deadline timer fired.
export async function on_ci(pr: number, ci: { green: boolean; timed_out?: boolean }): Promise<void> {
  await runs.resume(`pr-${pr}`, review, { ci });
}
```

`runs.start(run_id, flow, input)` begins a run and drives it until it finishes
or stops at a gate. `runs.resume(run_id, flow, { [gate_id]: data })` hands the
run the answer its gate is waiting for and drives it on. Both resolve to one of
three outcomes:

| `kind` | What it means |
| --- | --- |
| `done` | The flow finished, and `output` holds its result. |
| `suspended` | The run waits at the gate named by `id`, with the gate's `payload`, and `deadline_at` when the gate set a deadline. |
| `busy` | Another call is driving the run right now. Any data you passed waits for it in the run's inbox. |

Both take the same options as `run`, apart from `checkpoint_store` and
`resume_data`, which the driver owns.

## When a Worker Shuts Down

A drive that you stop with an `abort` signal normally leaves the run
`failed`. That's a problem for a host that treats a failure as final.
For example, [an A2A agent](./a2a.md#keeping-tasks-past-a-restart) deletes
the run as soon as its task fails.

If you want another worker to take over, pass
`{ abort: controller.signal, on_abort: 'preserve' }` as the fourth argument
to `start` or `resume`. When the signal interrupts the drive, the call still
rejects and the worker gives up its lease. The run stays `running`, just as
it would if the process had died. The next worker can call
`await runs.resume(run_id, flow, {})` to replay the flow with the answers
and checkpoints that the first worker saved. A step that throws on its own
still leaves the run `failed`.

## What the Driver Handles for You

Here's what the driver takes care of so that your handlers don't have to:

- **One owner at a time.** A worker can outlive its lease. A new owner can
  commit its work while the old worker is still inside a step.
  The [lease](#leases-and-the-inbox) is what makes that true. A resume that
  arrives mid-drive gets `busy` back, and its data waits in the run's inbox
  until the drive that holds the run reaches that gate.
- **Repeated events are safe.** If you start a run that already exists, it
  doesn't start over. A run that's waiting or done reports where it is, and
  one that failed or died mid-drive is driven again from its input. The first
  data to reach a gate is the data it gets, so a later event for the same gate
  is dropped, and so is data for a gate the run already passed, because
  changing it would change the replay. A webhook that's delivered twice
  changes nothing.
- **A bad event doesn't wedge the run.** When a gate's `resume_schema` refuses
  the data you sent, `resume` throws `resume_validation_error` and the run goes
  back to waiting at that gate. If a corrected answer came in while the gate
  was still checking the bad one, the run goes on with that instead, and
  `resume` reports where it got to. A step that throws marks the run failed,
  and the next event drives it again.
- **A changed flow fails loudly.** Each run records a fingerprint of its flow's
  shape, meaning the kinds, the ids you chose, and how they nest. If a deploy
  changes that shape while a run waits, the next drive throws
  `flow_changed_error` rather than replay different steps against old
  checkpoints. You can edit a prompt or change what a step does without tripping it,
  but adding, removing, moving, or renaming a step does trip it. Pass
  `on_flow_change: 'replay'` to `durable` when you mean to move the waiting
  runs onto the new shape. A run that waits at a gate you've renamed or removed
  moves at its next event, and asks at the gate that's there now. The shape
  doesn't show a gate that a step builds as it runs, so a run that waits at one
  asks there a second time.
- **Deadlines start once.** A gate with `deadline_ms` reports `deadline_at` on
  its outcome, counted from the moment the run first stopped there. Fascicle
  doesn't run the timer for you. Schedule one yourself (a queue message, a
  scheduler entry), and have it resume the gate with whatever a timeout means
  to your flow.

[`examples/durable-runs/main.ts`](../examples/durable-runs/main.ts) drives one
run through all of this, with a start, a webhook and a timer that land
together, and a webhook that's delivered twice.

## Checking On and Cleaning Up a Run

`runs.get(run_id)` tells you where a run stands without driving it. It resolves
to `undefined` when no such run exists, and otherwise to one of these:

| `kind` | What it means |
| --- | --- |
| `done` | The run finished, with its `output`. |
| `suspended` | The run waits at a gate, the same as the outcome above. |
| `running` | A drive is under way, or one died partway and the next event drives the run again. |
| `failed` | The last drive threw, and `error` holds its message. The next event drives the run again. |

Everything the driver keeps (the input, resume data, gate payloads, and the
output) goes through the store, so it has to survive JSON, the same as any
checkpointed value. Even the first drive reads the input back from the store,
so a run sees it the same way on every drive.

Nothing in the store expires on its own. Call `runs.delete(run_id)` once
you're done with a run, and it clears everything that the run kept. It resolves
`false` and leaves the run alone while a drive holds it. When your store has
retention of its own (an S3 lifecycle rule on the run's prefix, say), you can
let that do the job instead.

## Leases and the Inbox

Two calls on the same run can arrive at once, and only one of them should
drive it. A lease is how Fascicle decides which one.

A lease works like a library hold with a due date. The call that takes it is
the only one allowed to drive the run, and the hold lapses on its own if
nobody renews it. A drive takes the lease when it starts and renews it every
third of `lease_ms` while it works. `lease_ms` is an option on `durable`, and
it's 60 seconds unless you say otherwise. So the lease only runs out once a
drive stops answering, because its process died or stalled. Then the next call
on the run takes it over.

Under the hood, the lease is a claim on the run's scope in the store.
`claim(key, owner, ttl_ms)` resolves `true` when `owner` holds the key
afterwards (it was free, its last claim expired, or `owner` already held it and
just renewed it), and `false` while someone else holds it. `release(key,
owner)` gives a claim back.

The inbox is where an answer waits when it can't be used yet. A resume that
finds the run busy still writes its data into the run's inbox, under the gate's
id, and the inbox lives inside the run's record. The drive that holds the run
takes the data up when the run reaches that gate. If that drive dies first, the
next call on the run does, and a resume with no data is enough to nudge it.

A lease alone isn't enough, because a drive can stall past its lease and wake
up after another call has taken the run over. So every write to the run's
record also goes through the store's compare-and-set, which the next section
explains. A drive writes only over the version it last read, so the stalled one
finds the record changed and can't overwrite the drive that took over.

![Two runners reaching for one padlocked baton](./images/relay-baton-padlock.svg)

*Compare-and-set lets exactly one host write a run's record: `set_if` succeeds only for the version that `get_versioned` read, while the lease is a hold that lapses unless it keeps renewing.*

## The Store a Run Lives In

### What Compare-and-Set Means

Picture two people who edit one shared document. Each of them opens it, notes
the version number at the top, and makes a change. When they save, the
document takes the save only if its version is still the one they opened. The
first person to save wins. The second is told that the document changed since
they opened it, so they reopen it instead of wiping out the first person's
work. That rule is called compare-and-set: compare the version, and set the
value only when it matches.

A store does the same thing with two calls:

- `get_versioned(key)` reads a value along with its version, as
  `{ value, version }`, or `undefined` when nothing is stored there.
- `set_if(key, value, expected)` writes only while the key is still at the
  version `expected`, or only while nothing is stored there when `expected`
  is `null`. It resolves `true` when it wrote and `false` when someone else
  got there first. A lost race never throws, though a failure to reach the
  store does. When the write went in and only its answer got lost, the driver
  finds its own write as it reads the record again, and the run goes on.

The driver makes every write to a run's record through these two calls. They
decide a race between two of your handlers, or between a drive and an event
that arrives while it works.

So the store you hand to `durable` has to offer `scope`, `claim`, `release`,
`get_versioned`, and `set_if` on top of `get`, `set`, and `delete`.

### Choosing a Store

You get four stores in `fascicle/adapters`, and which one you want depends on
where your events land:

| Store | Survives the process | One machine or many | Extra packages | Compare-and-set |
| --- | --- | --- | --- | --- |
| `memory_store()` | No | One process | None | Yes, in memory |
| `filesystem_store({ root_dir })` | Yes | One machine, many processes | None | Yes, with a lock on each key, on a local disk only |
| `sqlite_store({ path })` | Yes | One machine, many processes, in one file | None (it uses `node:sqlite`, built into Node 24) | Yes, one SQL statement each |
| `object_store({ client, prefix })` | Yes | Many hosts, through a bucket | Your cloud SDK, such as `@aws-sdk/client-s3`, plus a short client you paste | Yes, when the service honors conditional writes |
| A store you write | Up to you | Up to you | Whatever your database needs | You write it, and `checkpoint_store_conformance` proves it |

In short, use `memory_store` in tests, `filesystem_store` or `sqlite_store`
when all your processes share one machine, and `object_store` once more than
one machine handles your events.

- **`memory_store`** holds your runs for as long as the process lives. It's
  the store for a test, and for a server whose runs may end when it does.
- **`filesystem_store`** holds them between the processes of one machine.
  Its claims and its conditional writes lean on the local filesystem being
  atomic, which a network filesystem doesn't promise, so don't share its
  directory between hosts. Every write holds a lock on its key while it
  works, which is a directory it makes beside the value and removes when it's
  done. That costs a `set` four filesystem calls where an unlocked one would
  make two, and writers to one key go one at a time. If a process dies inside
  a write, the next writer to that key waits until the lock is ten seconds
  old and then clears it.
- **`sqlite_store`** holds them between the processes of one machine too, in
  one file, on Node's built-in `node:sqlite`. SQLite runs each statement
  atomically across connections, so its claims and its conditional writes are
  one statement each. `sqlite_store({ path })` opens the file in WAL mode and
  waits `timeout_ms` (five seconds unless you say otherwise) on another
  connection's lock, and `close()` closes it.
- **`object_store`** holds them across a fleet. It keeps a run in a bucket,
  through a small client interface that you write over the SDK you already
  use, so when you run several instances of a web service, or workers on
  several machines, any of them can drive the same run.

### Keeping Runs in a Bucket

```ts
import { durable } from 'fascicle';
import { object_store } from 'fascicle/adapters';
import { S3Client } from '@aws-sdk/client-s3';
import { s3_object_client } from './s3_object_client.js';

const client = s3_object_client(new S3Client({}), 'my-bucket');
const runs = durable({ store: object_store({ client, prefix: 'runs/' }) });
```

Fascicle depends on no cloud SDK, so the client is yours to paste. This one is
for `@aws-sdk/client-s3`:

<!-- snippet: check -->
```ts
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { ObjectClient } from 'fascicle/adapters';

// A 412 says the condition failed. S3 answers 409 when a conditional write
// overlapped another, and a 404 `NoSuchKey` when an `If-Match` finds the key
// gone, and the store reads the object again in every case.
function lost(err: unknown): boolean {
  if (!(err instanceof S3ServiceException)) return false;
  const status = err.$metadata.httpStatusCode;
  return status === 412 || status === 409 || err.name === 'NoSuchKey';
}

export function s3_object_client(s3: S3Client, Bucket: string): ObjectClient {
  return {
    get: async (Key) => {
      try {
        const found = await s3.send(new GetObjectCommand({ Bucket, Key }));
        return { body: (await found.Body?.transformToString()) ?? '', etag: found.ETag ?? '' };
      } catch (err) {
        if (err instanceof NoSuchKey) return undefined;
        throw err;
      }
    },
    put: async (Key, Body, condition) => {
      const IfNoneMatch = condition && 'if_none_match' in condition ? '*' : undefined;
      const IfMatch = condition && 'if_match' in condition ? condition.if_match : undefined;
      try {
        await s3.send(new PutObjectCommand({ Bucket, Key, Body, IfNoneMatch, IfMatch }));
        return true;
      } catch (err) {
        if (condition !== undefined && lost(err)) return false;
        throw err;
      }
    },
    delete: async (Key) => {
      await s3.send(new DeleteObjectCommand({ Bucket, Key }));
    },
    list: async (Prefix, StartAfter) => {
      const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, StartAfter }));
      const keys = (page.Contents ?? []).flatMap(({ Key }) => (Key === undefined ? [] : [Key]));
      const last = keys.at(-1);
      return page.IsTruncated && last !== undefined ? { keys, next: last } : { keys };
    },
  };
}
```

The role you run it under needs `s3:GetObject`, `s3:PutObject`, and
`s3:DeleteObject` on your prefix, and `s3:ListBucket` on the bucket. S3 checks
a conditional write against the object, so `s3:PutObject` alone won't get you
one. A bucket policy can require a condition on every put, and you shouldn't
add one here, because the store writes your checkpoint values without a
condition and the policy would refuse them.

### Other Services

Here's what you change for another service:

- **Cloudflare R2 and Tigris** take this client as it is, once you set the
  endpoint on your `S3Client`. On Tigris, pick a bucket whose reads see the
  last write everywhere, since a run can't live in a bucket whose reads lag.
- **Google Cloud Storage** wants a client that you write over its own SDK.
  Google documents `If-Match` and `If-None-Match` on its S3-compatible API
  for reads only, so you condition a write on the object's generation
  instead. Create with `ifGenerationMatch: 0`, replace with the generation
  you read, and hand the generation back as the `etag`. GCS throttles writes
  to one object name past about one a second, so retry a 429.
- **Azure Blob Storage** wants a client over its own SDK as well. Its
  conditions are the same two headers, and a create that loses can come back
  as a 409 `BlobAlreadyExists` in place of a 412, which your client should
  report as a failed condition.
- **MinIO's community server and Backblaze B2** aren't ones you should use.
  MinIO's server is archived, and its last release can let a conditional put
  through unchecked. B2 documents no conditional write at all.

### Proving a Store Works

The worst failure for this design is a service that accepts your condition
and quietly ignores it, since two writers then both win and nothing errors. So
before you trust a service with your runs, run `checkpoint_store_conformance`
from `fascicle/testing` against a real bucket once (see
[testing.md](./testing.md#checkpoint_store_conformance)). It takes a function
that makes a fresh store, runs every check of the store contract against it,
and resolves to a report of what `passed`, what `failed`, and what it
`skipped`. Its racing checks are what catch a service that ignores conditions,
so assert that `failed` comes back empty. Fascicle's own repository keeps that
run as
[`test/live/object_store_live.test.ts`](../test/live/object_store_live.test.ts),
which takes the client above to a bucket you name and deletes what it wrote.
It also holds a renewal and a save until the lease has expired and a
second worker has written a new draft. Both late writes have to lose.

To try it, configure the SDK for your test bucket, set
`FASCICLE_LIVE_S3_BUCKET` and `FASCICLE_LIVE_S3_REGION`, and run
`LIVE_TESTS=1 pnpm exec vitest run test/live/object_store_live.test.ts`.
For R2 or another service set `FASCICLE_LIVE_S3_ENDPOINT` as well.
Check that all four tests ran. Without a bucket only the in-memory test
runs. The suite makes several hundred requests under a fresh prefix in
`fascicle-live/`. If you keep versions, deleting an object leaves its
older versions in the bucket.

### Writing Your Own Store

If you'd rather keep runs in Postgres or DynamoDB, write a store over the
client you already use and prove it with the same suite. Each has the
conditional write the contract asks for. In Postgres it's a version column,
with `UPDATE ... WHERE version = $1` to replace a value and `INSERT ... ON
CONFLICT DO NOTHING` to create one. In DynamoDB it's a condition expression,
`attribute_not_exists` to create and a comparison on a version attribute to
replace. [`examples/object-store/`](../examples/object-store/) walks through
how `object_store` builds its keys, its claims, and its `clear`, which is the
pattern to copy.

## Upgrading the Run Store

If you're upgrading a service that already has runs in its store, stop
the workers and back up the store first. The driver writes `format: 3`.
An older driver that finds a record it can't read thinks that it has
never seen the run and starts it again. So you'll want the same version
everywhere before you let a worker take a job. If you haven't written
anything yet you can roll back. If you have, stop the workers, restore
the backup and check what they've done since you took it.

What about a run that's still waiting for someone? The first drive brings
a record that uses format 1 or 2 forward. A run that kept its inbox in a
separate scope still looks there first for each answer. Both formats can
read the checkpoints that the old driver saved. A `suspend` can take its
answer as before. But if you used a `gate` that showed someone a draft,
how do you know that the draft you have is the one they saw? The old
record can't tell you. You'll get a `gate_result_error` whose reason is
`unverified`. Check what the app did and ask again under a new run id.
A run that's already done keeps its output.

Each time you save a checkpoint, the driver writes a fresh value, then
saves its key and digest in the record. That's a second write, and steps
that run in parallel take turns making it. A gate keeps the key of the
result that it showed, even when all you saw was the summary that `format`
made of it. If you've given the gate a store of its own, the driver keeps
a copy of the result in the run store too. When that copy changes or
disappears the resume fails. Restore the original before you try again.

The more keys you use, scopes you clear and approvals you ask for, the
larger the record gets. The values that you replace stay in the run's
scope until you delete it. A worker that's still writing when you delete
a run can leave a value behind. Once you're sure the old workers have
stopped, call `delete` again before you reuse the id. Even a store that
can't list keys can clear the scope. Don't clear it if you've already
given the id to another job.

### How Much Does the Driver Write?

Each time you add a key the driver writes the whole list of references
again. Double the number of distinct keys and you can end up writing
about four times as much. With a lot of small steps, try putting one
checkpoint around the sequence you can afford to repeat.

I ran `node bench/reliability.mjs` against v0.22.0 and the format 3
driver on Node 24.24.0 with the memory store. One worker saved the string
`draft` under each key, waited at one gate and resumed. All three passes
gave the same counts. The bytes count the JSON values passed to `set` and
`set_if`. A database or bucket adds its own overhead.

| Checkpoints before the gate | Writes with format 2 | Writes with format 3 | Bytes with format 2 | Bytes with format 3 | Largest format 3 record in bytes |
| --- | --- | --- | --- | --- | --- |
| 1 | 7 | 9 | 1,591 | 5,287 | 957 |
| 10 | 16 | 27 | 1,654 | 26,011 | 2,560 |
| 100 | 106 | 207 | 2,284 | 1,030,822 | 18,671 |

## When a Worker Loses the Reply

Suppose the service saves a comment and the worker dies before it gets the
receipt. A checkpoint can't tell you whether that happened. Plan for
at-least-once execution. In [the example](../examples/durable-runs/main.ts),
`recover_post` builds the same operation key from the job id, operation
and revision on both attempts. The service returns the first receipt if
the content matches and refuses changed content. Give a new job a fresh
job id, even if it uses the same run id. If the service can't recognize a
repeat or look up a receipt, stop and reconcile the post before retrying.

## When Something Goes Wrong

| What you see | When it happens | What to do |
| --- | --- | --- |
| A `busy` outcome | Another call is driving the run. | Nothing. Your data waits in the inbox, and the drive that holds the run takes it up. |
| `resume_validation_error` | The gate's `resume_schema` refused the data you sent. The run goes back to waiting at the gate. | Fix the data and resume again. |
| A run in the `failed` state | A step threw during the last drive. | Fix the cause, then send any event (a resume with no data is enough) to drive it again. |
| `flow_changed_error` | A deploy changed the flow's shape while the run waited. | Finish the run on the flow it started with, delete it, or pass `on_flow_change: 'replay'` to `durable`. |
| `run_not_found_error` | You resumed a run id with no record: it was never started, it was deleted, or the driver could not read its record. | Start the run before you resume it, or run one driver version across your hosts. |

The error messages carry the run id and say the same thing as the table. A
`flow_changed_error`, for one, reads like ``durable run pr-42 started on a flow
of another shape (...): finish it on the flow it started with, delete it, or
drive it with on_flow_change: 'replay'``.

## Streaming a Durable Run

A drive runs your flow without `run.stream`, so by default its model calls
don't record their chunks. Pass `record_chunks: true` and they do. Every
`model_call` in the drive then records a `model_chunk` event on the drive's
`trajectory` for each chunk the provider sends, the same events that
`run.stream` yields, and the call streams from the provider as it would under
`run.stream`.

```ts
import { durable } from 'fascicle';
import type { TrajectoryLogger } from 'fascicle';
import { filesystem_store } from 'fascicle/adapters';

const runs = durable({ store: filesystem_store({ root_dir: '.runs' }) });

const to_client: TrajectoryLogger = {
  record: (event) => {
    if (event.kind === 'model_chunk') send_to_client(event);
  },
  start_span: (name) => name,
  end_span: () => {},
};

await runs.start('pr-42', flow, { pr: 42 }, { trajectory: to_client, record_chunks: true });
```

No channel or buffer comes with the flag. The chunks reach your logger
synchronously and in order, so the logger is where you forward them, to a
socket or a server-sent event stream or wherever your client listens.

A drive that resumes runs the flow again from its input, so a `model_call`
before the gate streams the same text a second time unless a `checkpoint`
holds it. The runner records a `step_replayed` event when such a step starts,
which is your cue to drop its chunks. `fascicle/a2a` builds on exactly this,
and [a2a.md](./a2a.md#streaming) describes what it does with the chunks.
