# object-store

A durable run kept in a bucket, through `object_store` from
`fascicle/adapters`. The store sits over a small client interface, and it has
the scopes, the claims, and the conditional writes that `durable` needs, so a
run that waits at a gate can live where every host in a fleet reaches it. The
client here is an in-memory fake with S3's shape. Swap in a real one and the
store works the same way
([durable-runs.md](../../docs/durable-runs.md#the-store-a-run-lives-in)
has one for `@aws-sdk/client-s3`).

![Terminal output of the object-store example](./screenshot.png)

## What It Teaches

Use this when your drivers run on more than one machine and a local file store won't do. The example shows what a store over a bucket has to get right (keys, conditional writes, claims, and clearing a scope), and how `checkpoint_store_conformance` proves that it did. If you write a store of your own, that suite is the test to run it against.

## What You Need

Nothing but pnpm and Node 24 or newer. The bucket is an in-memory fake, so there is no key, no network, and no model.

## How the Store Works

Four parts of it are easy to get wrong in a store of your own, and the
conformance suite checks each one.

- **Keys.** A scope is a key prefix, and every name is percent-encoded before
  it joins one, dots included. Values, claims, and nested scopes each sit
  under a segment of their own (`v/`, `c/`, `s/`). So two names can't reach the
  same object however alike they look, and clearing scope `a` deletes what's
  under its own prefix and never touches a scope named `a/b`. A name whose
  encoding runs past 128 characters is cut to 64 and given a hash of the whole
  name, which keeps a key under S3's 1,024-byte limit.
- **Conditional writes.** A value's version is its ETag. `set_if` creates with
  `If-None-Match: *` and replaces with `If-Match` on the version it was given,
  so when writers race, the bucket takes exactly one of their writes. A
  condition that fails is read again before it counts. An SDK that retries a
  put whose answer got lost sees its own earlier write as the conflict, so
  when the object holds the body that this call sent, the write landed.
- **Claims.** A claim is an object that holds its owner and expiry, and it
  changes hands through the same two conditions, on the ETag the claimer just
  read. A release overwrites the claim as expired rather than deleting it. A
  plain delete could erase a claim that another owner took in between, and
  not every service has a conditional delete.
- **Clear.** It lists the scope's prefix a page at a time and deletes each
  key, following the continuation the way every real listing needs. The
  scope's own claims go last. A listing is sorted, and `c/` comes ahead of
  `s/` and `v/`, so deleting in listing order would free the lease that
  `durable` deletes a run under while later pages still held the run.

`run_object_store()` runs `checkpoint_store_conformance` with a fresh bucket for
each check and a `corrupt` hook, so the damage checks run too, and
`test/examples.test.ts` holds it to no failures and nothing skipped. Then it
drives an expense report through `durable`:

1. The report comes in and starts the run. It totals the receipts inside a
   checkpoint and stops at the manager's approval. The bucket now holds the
   run's record, the checkpointed total, and the lease it released.
2. The approval arrives on a client and a driver of its own, the way a second
   process would bring it, and finishes the run.
3. Deleting the run clears its scope, and the bucket is empty again.

Every step is a deterministic stub: no engine layer, no network, no LLM calls.

## Flow

```text
expense        sequence: reimburse an expense report once a manager approves it
├─ checkpoint  keep the total in the bucket
│  └─ total    add up the receipts
├─ approve     suspend: wait for a manager to sign off
└─ reimburse   pay the employee back
```

## How to Run

```bash
pnpm exec tsx examples/object-store/main.ts
```

## What You'll See

A JSON report. It says that all 49 conformance checks passed with none failed or skipped, that the run is waiting at `approve` with three objects in the bucket (the run's record, the checkpointed total, and the released lease), that the approval finished it, and that deleting the run left the bucket empty.

## Read Next

- [docs/durable-runs.md](../../docs/durable-runs.md#the-store-a-run-lives-in) explains compare-and-set, the four stores, and how to write one of your own.
- [durable-runs](../durable-runs/) is the same kind of flow over a store on one machine.
- [Lesson 15, Pause and Pick Up Later](../../docs/learn/15-pause-and-pick-up-later.md) teaches `durable` step by step.
