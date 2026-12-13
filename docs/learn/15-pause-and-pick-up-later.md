# Pause and Pick Up Later

Every flow that you've built so far has run from its first step to its last in
one go, while you watched. Real work often has to wait in the middle. A reply
to a customer should wait for a person to read it before it goes out. A review
bot waits for the tests to finish, and a job waits for a webhook, which is a
message that another service sends your program when something happens. That
wait can take minutes or days, and your program shouldn't sit there holding a
process open the whole time.

In this lesson you'll pause a flow until a person says yes, stop it from paying
for the model twice when it picks up again, and then keep the waiting run in a
file, so that a different process, started later, can finish it.

You still don't need a key. The stub plays the model, and every store in this
lesson lives in memory or in a file on your machine. About thirty-five minutes.

![The creature asleep beside a bookmarked book](../images/learn/plate-15-sleep-and-waking.svg)

*A durable run sleeps with a bookmark in its book, keeps the book and the draft in a store, and wakes in a fresh process to open it at the same page.*

## A Flow That Waits

The app for this lesson drafts a reply to a customer's message and holds it
until somebody approves it. Make a `pause` folder in your workbench. First, a
stand-in model that says so every time it's called, so you can count the calls.
Create `pause/stub.ts`:

```ts
// pause/stub.ts
import type { Engine } from 'fascicle'
import { make_stub_engine } from 'fascicle/testing'

// a stand-in model that says so every time it's called, so you can count
export function make_reply_stub(): Engine {
  return make_stub_engine([{
    prefix: 'pause/reply',
    content: (_options, call_index) => {
      console.log(`(the model wrote draft ${call_index + 1})`)
      return 'Sorry for the wait. Your refund went out today.'
    },
  }])
}
```

A stub's `content` can be a function, as the [agent primer](./agent-primer.md)
mentions, and the stub calls it each time a request matches. Its second
argument counts the matching calls from zero. In a real app, each of those
calls is one that you pay for.

Now the flow. Create `pause/flow.ts`:

```ts
// pause/flow.ts
import { model_step, sequence, suspend } from 'fascicle'
import type { Engine, Step } from 'fascicle'
import { z } from 'zod'

export const REPLY = `pause/reply
You answer a customer's message in two short, friendly sentences.`

export function make_writer(engine: Engine, model: string): Step<string, string> {
  return model_step({ engine, model, system: REPLY, id: 'write', description: 'the model drafts a reply' })
}

export function build_replier(engine: Engine, model: string): Step<string, string> {
  const write = make_writer(engine, model)
  return sequence([
    write,
    suspend({
      id: 'approve', description: 'a person says yes or no to the draft',
      on: (draft: string) => console.log(`waiting for a yes or a no on: ${draft}`),
      resume_schema: z.object({ approved: z.boolean() }),
      combine: (draft: string, decision) => (decision.approved ? `sent: ${draft}` : 'not sent'),
    }),
  ])
}
```

Here's what each piece of `suspend` is for:

- **`id`** names the pause. The answer that comes back later is addressed to
  this id, so it has to be an identifier, and each pause in a flow needs its
  own.
- **`on`** runs once, when the flow first reaches the pause. It's where a real
  app tells a person that something is waiting, with a message in a chat
  channel, an email, or a row in a queue. Here it prints the draft.
- **`resume_schema`** is the shape of the answer, checked when it arrives, the
  same way a model step checks a model's reply against its `schema`.
- **`combine`** runs when the answer arrives. It gets the value that reached
  the pause (the draft) and the checked answer, and what it returns is the
  step's output.

Now run it. Create `pause/main.ts`:

```ts
// pause/main.ts
import { run } from 'fascicle'
import { build_replier } from './flow.js'
import { make_reply_stub } from './stub.js'

const engine = make_reply_stub()
try {
  const outcome = await run.until_suspended(build_replier(engine, 'stub'), 'Where is my refund?')
  if (outcome.kind === 'suspended') {
    console.log(`paused at ${outcome.id}, showing`, outcome.payload)
    const resumed = await outcome.resume({ approved: true })
    if (resumed.kind === 'done') console.log(resumed.output)
  }
} finally {
  await engine.dispose()
}
```

```bash
pnpm exec tsx pause/main.ts
```

```text
(the model wrote draft 1)
waiting for a yes or a no on: Sorry for the wait. Your refund went out today.
paused at approve, showing { input: 'Sorry for the wait. Your refund went out today.' }
(the model wrote draft 2)
sent: Sorry for the wait. Your refund went out today.
```

`run.until_suspended` is `run` for a flow that can pause. When the flow pauses,
the run doesn't hang and it doesn't throw. It stops, and the promise resolves
to an outcome whose `kind` says what happened. A `done` outcome carries the
`output`. A `suspended` outcome carries the `id` of the pause, a `payload`
whose `input` is the value that reached it, so you can show the person what
they're being asked about, and a `resume` function that you call with the
answer. Here the program answers right away, standing in for a person who
answered quickly.

## Resume Runs the Flow Again

Look at the output again. The model wrote two drafts, one before the pause and
one after it. That isn't a bug. When the run paused, it unwound completely, so
nothing was left waiting in memory, and that's what lets a pause last for days.
The cost is that `resume` runs the flow again from its original input, with the
answer filed under the pause's id, and every step before the pause runs again
on the way.

For a plain function, running again is harmless. For a model, it's a second
bill, and it's worse than that. A real model can write a different draft the
second time, so the reply that goes out might not be the one that the person
approved.

You don't have to run a flow to find the steps that would run again.
`describe.replays` reads the flow's shape and names them. Create
`pause/replays.ts`:

```ts
// pause/replays.ts
import { describe } from 'fascicle'
import { build_replier } from './flow.js'
import { make_reply_stub } from './stub.js'

console.log(describe.replays(build_replier(make_reply_stub(), 'stub')))
```

```bash
pnpm exec tsx pause/replays.ts
```

```text
[ { id: 'write', label: 'write', gates: [ 'approve' ] } ]
```

It names `write`, the model step, and the pause it runs before. Every model
step counts, because a model call is a side effect, meaning that it does
something outside your program (here, something that costs money). A test that
expects `describe.replays` to come back empty catches a step like this before
anyone pays for it.

## Keep the Draft in a Store

The fix is to remember the draft. `checkpoint` wraps a step and keeps its
result in a store, which is any place that can hold a value under a name and
hand it back later. On the first run, the checkpoint runs the step and saves
what it returns. On every run after that, it reads the saved value instead of
running the step. Replace `pause/flow.ts`:

```ts
// pause/flow.ts
import { checkpoint, model_step, sequence, suspend } from 'fascicle'
import type { Engine, Step } from 'fascicle'
import { z } from 'zod'

export const REPLY = `pause/reply
You answer a customer's message in two short, friendly sentences.`

export function make_writer(engine: Engine, model: string): Step<string, string> {
  return model_step({ engine, model, system: REPLY, id: 'write', description: 'the model drafts a reply' })
}

export function build_replier(engine: Engine, model: string): Step<string, string> {
  const write = make_writer(engine, model)
  return sequence([
    // keep the draft in the run's store, and read it back on a resume
    checkpoint(write, { key: 'draft', on_write_error: 'fail', on_read_error: 'fail' }),
    suspend({
      id: 'approve', description: 'a person says yes or no to the draft',
      on: (draft: string) => console.log(`waiting for a yes or a no on: ${draft}`),
      resume_schema: z.object({ approved: z.boolean() }),
      combine: (draft: string, decision) => (decision.approved ? `sent: ${draft}` : 'not sent'),
    }),
  ])
}
```

The checkpoint needs a store to keep the draft in, and the run gives it one.
`memory_store`, from `fascicle/adapters`, holds values for as long as the
process lives. Replace `pause/main.ts`:

```ts
// pause/main.ts
import { run } from 'fascicle'
import { memory_store } from 'fascicle/adapters'
import { build_replier } from './flow.js'
import { make_reply_stub } from './stub.js'

const engine = make_reply_stub()
try {
  const outcome = await run.until_suspended(build_replier(engine, 'stub'), 'Where is my refund?', {
    checkpoint_store: memory_store(),
  })
  if (outcome.kind === 'suspended') {
    console.log(`paused at ${outcome.id}, showing`, outcome.payload)
    const resumed = await outcome.resume({ approved: true })
    if (resumed.kind === 'done') console.log(resumed.output)
  }
} finally {
  await engine.dispose()
}
```

```bash
pnpm exec tsx pause/main.ts
```

```text
(the model wrote draft 1)
waiting for a yes or a no on: Sorry for the wait. Your refund went out today.
paused at approve, showing { input: 'Sorry for the wait. Your refund went out today.' }
sent: Sorry for the wait. Your refund went out today.
```

One draft. The resume read it back from the store, so the reply that went out
is the one that the person saw. Run `pnpm exec tsx pause/replays.ts` again, and
it agrees:

```text
[]
```

A few details are worth knowing:

- **`key`** is the name that the draft goes under in the store. A fixed name
  like `'draft'` works because one store holds one job. Two customers' replies
  in one store would both be called `draft`, and later in this lesson `durable`
  gives each run a store of its own.
- **`on_write_error` and `on_read_error`** say what happens when the store
  fails. By default the checkpoint treats a failed write or read as a missed
  save and carries on, since a checkpoint is usually only a cache. Here a
  person is shown the draft, so `'fail'` stops the run instead, rather than ask
  for a yes on a draft that the store never kept, or write a new one after the
  yes.

## A Gate Does Both

A checkpoint and then a pause is such a common pair that Fascicle packages it
as `gate`. A gate runs its step, keeps the result, pauses with that result as
the payload, and on a resume passes the kept result through unchanged. Create
`pause/gated.ts`:

```ts
// pause/gated.ts
import { gate, run, sequence, step } from 'fascicle'
import { memory_store } from 'fascicle/adapters'
import { make_writer } from './flow.js'
import { make_reply_stub } from './stub.js'

const engine = make_reply_stub()
const flow = sequence([
  gate(make_writer(engine, 'stub'), { id: 'approve', store: memory_store() }),
  step('send', (draft: string) => `sent: ${draft}`),
])
try {
  const outcome = await run.until_suspended(flow, 'Where is my refund?')
  if (outcome.kind === 'suspended') {
    console.log(`paused at ${outcome.id}, showing`, outcome.payload)
    const resumed = await outcome.resume('yes')
    if (resumed.kind === 'done') console.log(resumed.output)
  }
} finally {
  await engine.dispose()
}
```

```bash
pnpm exec tsx pause/gated.ts
```

```text
(the model wrote draft 1)
paused at approve, showing { input: 'Sorry for the wait. Your refund went out today.' }
sent: Sorry for the wait. Your refund went out today.
```

A gate doesn't read the answer. Any answer at all counts as a yes, so
`resume(true)` would have worked as well as `resume('yes')`, and so would
`resume(false)` or `resume('no')`. A no means that you never resume the run. That suits a flow where the only question is
"may this go ahead?" When the answer has to change what the flow does, as the
replier's `not sent` does, write a `checkpoint` and a `suspend` yourself, the
way `pause/flow.ts` does.

A gate also needs a store to resume. Its own `store` comes first, and without
one it uses the run's `checkpoint_store`. A gate with neither can still pause,
but its resume fails rather than run the model again and pass a draft that
nobody saw. The first Try It at the end of this lesson shows you that error.

## Survive a Restart

Everything so far still lives in one process. The `resume` function on an
outcome is a closure, a function that remembers the run it came from, and it
lives in memory. Stop the process, and it's gone, along with the draft in the
`memory_store`. A person who answers tomorrow has nothing to answer.

`durable` keeps a run in a store instead. It saves the run's input, the
answers that its pauses have taken, and where it stopped, all under a run id
that you choose, such as the ticket number. Start with it on a `memory_store`,
in one process, to see how it behaves. Create `pause/keep.ts`:

```ts
// pause/keep.ts
import { durable } from 'fascicle'
import { memory_store } from 'fascicle/adapters'
import { build_replier } from './flow.js'
import { make_reply_stub } from './stub.js'

const engine = make_reply_stub()
const replier = build_replier(engine, 'stub')
const runs = durable({ store: memory_store() })
try {
  console.log(await runs.start('ticket-7', replier, 'Where is my refund?'))
  console.log(await runs.get('ticket-7'))
  console.log(await runs.resume('ticket-7', replier, { approve: { approved: true } }))
  console.log(await runs.resume('ticket-7', replier, { approve: { approved: false } }))
} finally {
  await engine.dispose()
}
```

```bash
pnpm exec tsx pause/keep.ts
```

```text
(the model wrote draft 1)
waiting for a yes or a no on: Sorry for the wait. Your refund went out today.
{
  kind: 'suspended',
  run_id: 'ticket-7',
  id: 'approve',
  payload: { input: 'Sorry for the wait. Your refund went out today.' }
}
{
  kind: 'suspended',
  run_id: 'ticket-7',
  id: 'approve',
  payload: { input: 'Sorry for the wait. Your refund went out today.' }
}
{
  kind: 'done',
  run_id: 'ticket-7',
  output: 'sent: Sorry for the wait. Your refund went out today.'
}
{
  kind: 'done',
  run_id: 'ticket-7',
  output: 'sent: Sorry for the wait. Your refund went out today.'
}
```

Each line of `pause/keep.ts` shows you one thing:

1. **`runs.start`** drives the run until it pauses or finishes, and resolves to
   the same kind of outcome as before, with the run id on it.
2. **`runs.get`** reads where a run is, straight from the store, without
   running anything. A web page that lists the replies waiting for approval
   would call it.
3. **`runs.resume`** takes the answers keyed by pause id, so `{ approve: ... }`
   answers the pause called `approve`, and drives the run again from its input.
   The model didn't write a second draft, because `durable` hands each run a
   store of its own, and the checkpoint keeps the draft in it.
4. **The second resume changed nothing.** The first answer to reach a pause is
   the one that it keeps, so a late "no," or a webhook that's delivered twice,
   can't change a run that's already done.

## From One Process to the Next

The run now lives in a store, so it can outlive the process as soon as the
store does. `sqlite_store` keeps runs in one SQLite database file, a small
database in a single file, and it uses the copy of SQLite that's built into
Node, so there's nothing to install. Create `pause/runs.ts`:

```ts
// pause/runs.ts
import { durable } from 'fascicle'
import { sqlite_store } from 'fascicle/adapters'

// one file on disk holds every run, so a run outlives the process that started it
export const store = sqlite_store({ path: 'runs.db' })
export const runs = durable({ store })
```

The database holds your customers' messages and every draft, so keep it out of
git. Add this line to your `.gitignore` (the `*` covers the two files that
SQLite keeps beside the database while it's open):

```text
runs.db*
```

Now two programs, one for each event. The first starts a run when a message
arrives. Create `pause/start.ts`:

```ts
// pause/start.ts
import { build_replier } from './flow.js'
import { runs, store } from './runs.js'
import { make_reply_stub } from './stub.js'

const [ticket = 'ticket-8', message = 'Where is my refund?'] = process.argv.slice(2)
const engine = make_reply_stub()
try {
  const outcome = await runs.start(ticket, build_replier(engine, 'stub'), message)
  console.log(`${ticket} is ${outcome.kind}`)
} finally {
  await engine.dispose()
  store.close()
}
```

The second hands a person's answer to the run. Create `pause/answer.ts`:

```ts
// pause/answer.ts
import { build_replier } from './flow.js'
import { runs, store } from './runs.js'
import { make_reply_stub } from './stub.js'

const [ticket = 'ticket-8', answer = 'yes'] = process.argv.slice(2)
const engine = make_reply_stub()
try {
  const outcome = await runs.resume(ticket, build_replier(engine, 'stub'), { approve: { approved: answer === 'yes' } })
  console.log(outcome.kind === 'done' ? outcome.output : `${ticket} is ${outcome.kind}`)
} finally {
  await engine.dispose()
  store.close()
}
```

Run the first one:

```bash
pnpm exec tsx pause/start.ts
```

```text
(the model wrote draft 1)
waiting for a yes or a no on: Sorry for the wait. Your refund went out today.
ticket-8 is suspended
```

That process has ended, and the run is in `runs.db`. Go and make a cup of tea
if you like. Then answer it, from a brand new process:

```bash
pnpm exec tsx pause/answer.ts
```

```text
sent: Sorry for the wait. Your refund went out today.
```

The second process built the flow again, read the run from the file, and
finished it, and the model never ran. The draft that went out is the one that
was written, and shown, by the first process. That's a durable run. A server
can restart, or a webhook can land in a fresh process an hour later, and the
run picks up where it stopped.

Both programs call `store.close()` in `finally`, for the same reason that they
dispose the engine. An open database holds on to its file until something
closes it.

## When the Run Lives on Many Hosts

You don't need this part yet, so read it rather than type it. It's here so that
you know where to go when your app grows past one machine.

`sqlite_store` holds runs between the processes of one machine. When you run
several copies of a server, or workers on several machines, any of them can
receive the answer for a run, so they all need to reach the same store. You
pick a store by where your events land:

| Store | Holds runs | Use it for |
| --- | --- | --- |
| `memory_store` | until the process ends | tests, and servers whose runs may end when they do |
| `filesystem_store` | in a folder, between the processes of one machine | one machine, one file per value |
| `sqlite_store` | in one file, between the processes of one machine | one machine, one file for everything |
| `object_store` | in a storage bucket, such as Amazon S3 | many machines, a fleet |

With many hosts, two of them can get the same event at the same moment. A
webhook and a deadline timer can land together, and both would try to finish
the run. `durable` settles that with a compare-and-set, which is a write that
says "save this, but only if nobody has changed it since I read it." The first
writer wins, and the second sees that it lost and backs off, so the reply goes
out once. A store that `durable` can use has to offer that kind of write, and
each of the four above does. `object_store` gets it from the conditional
writes that a bucket like S3 supports, through a small client that you paste
over the cloud SDK that you already use.

A few more things change when runs last a long time, and
[Durable Runs](../durable-runs.md) covers them all:

- **A run that's being driven answers `busy`.** If an answer arrives while
  another process is driving the run, `resume` returns `busy`, and the answer
  waits with the run until the process that holds it takes it up.
- **A changed flow fails loudly.** Each run records the shape of its flow. If
  you deploy a flow of a different shape while a run waits, the next drive
  throws `flow_changed_error` rather than replay new steps against old saved
  results.
- **Nothing expires on its own.** Call `runs.delete(run_id)` when you're done
  with a run.
- **A pause can have a deadline.** `deadline_ms` on a `suspend` puts a
  `deadline_at` on the outcome, and your own timer resumes the run when it
  passes.
- **Check a store before you trust it.** `checkpoint_store_conformance`, from
  `fascicle/testing`, runs the checks that a store has to pass, its racing
  writes included, against a store of your own or a real bucket (see
  [testing.md](../testing.md#checkpoint_store_conformance)).

## With Your Agent

> Read pause/flow.ts, and list every step that would run again when the run
> resumes. Then check your list with describe.replays.

A good answer names no step in the checkpointed flow, and says why. If your
agent suggests wrapping the `suspend` in the checkpoint too, push back. A
checkpoint around both saves its result only after the answer arrives, so it
can't protect the model step from the replay.

> Add a second pause to the replier, after the approval, that waits for the
> customer to confirm the reply arrived. Use durable on sqlite_store, and show
> me a run that starts, takes both answers from separate processes, and
> finishes.

Check that the new pause has an id of its own, that `pause/replays.ts` still
prints `[]`, and that the model wrote only one draft across all three
processes.

## Try It

1. In `pause/gated.ts`, take out `store: memory_store()` and run it. Read the
   error. What does it tell you to do instead? Put the store back afterwards.
2. Run `pnpm exec tsx pause/start.ts ticket-9 "My parcel never came."`, then
   `pnpm exec tsx pause/answer.ts ticket-9 no`, and then answer the same
   ticket with `yes`. Which answer won, and why?
3. Start `ticket-10`, then wrap `write` in a `retry` inside `pause/flow.ts`
   before you answer it. What does the error say your three choices are? Undo
   the change, and answer the ticket.

## Remember

- `suspend` pauses a flow for an answer from outside it, and
  `run.until_suspended` reports the pause as an outcome rather than an error.
- A resume runs the flow again from its input, so every step before the pause
  runs again, unless something kept its result.
- `checkpoint` keeps a step's result in a store, and `describe.replays` names
  the steps that still need one.
- `gate` is a checkpoint and a pause in one, and it needs a store to resume.
- `durable` keeps the run itself in a store, so a fresh process can finish it.
  `memory_store` lasts as long as the process, and `sqlite_store` as long as
  the file.
- Many hosts need a store that every host can reach, with writes that only
  land if nobody got there first.

That's the course. You started with a function that added two numbers, and
you've finished with flows that call models, models that call your own code,
and runs that wait days for a person and survive a restart while they wait.
Along the way you picked up a method for turning ideas into flows, and a shared
vocabulary with your agent. Go build something.

[← Give the Model Hands](./14-give-the-model-hands.md) · [Back to the course map](./README.md)
