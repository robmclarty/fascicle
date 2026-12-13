# viewer-demo

A run with a bit of everything in it, recorded to a file for the viewer. The
flow has a fan-out, two maps, a retry that fails once and then succeeds, and a
fallback that recovers from a step that always throws. Every step is a stub
with a short sleep, so the timings on the canvas have something to show.

![The viewer's run canvas for the demo](./screenshot.png)

## What It Teaches

Use this when you want to see what the viewer's run canvas shows before you
point it at a run of your own, or when you're working on the viewer and need a
run that has every shape in it. The program runs the flow once with
`filesystem_logger({ output_path: '.trajectory.jsonl' })`, so the whole
trajectory lands in one file at the root of the repo. `fascicle-viewer` then
reads that file and draws the run: the parallel branches side by side, the
retry's failed attempt and the one that worked, and the fallback taking over
from its primary.

## What You Need

Nothing but pnpm and Node 24 or newer. No key, no network, no model. The
viewer serves on `http://127.0.0.1:4242` and opens your browser.

## Flow

```text
sequence              a deterministic run with a varied span tree to view
├─ fetch_brief        look up the topic brief and its three sources
├─ explode_sources    pull out the list of sources
├─ parallel           summarize and score the same sources side by side
│  ├─ summaries  map  summarize every source at once
│  │  └─ summarize    summarize one source
│  └─ scores  map     score the sources, two at a time
│     └─ score        score one source
├─ to_topic           set the results aside and restart from the topic
├─ retry              up to three attempts, with a short backoff between them
│  └─ flaky_enrich    throws on its first attempt, then marks the topic enriched
├─ fallback           recover with a safe default when the primary throws
│  ├─ always_throws   the primary path, which always throws
│  └─ safe_default    the backup, which returns a default brief
└─ finalize           wrap the recovered value in an ok payload
```

## How to Run

```bash
pnpm exec tsx examples/viewer-demo/main.ts
pnpm fascicle-viewer .trajectory.jsonl
```

The first command runs the flow and writes `.trajectory.jsonl`. The second
starts the viewer on that file.

## What You'll See

The first command prints `done:` and the final value, which shows that the
fallback's default came through. The viewer draws the canvas in the screenshot
above, with the run's time, the retry it absorbed, and a scar for the
fallback's failed primary across the top.

## Read Next

- [docs/viewer.md](../../docs/viewer.md#the-run-canvas) explains what each mark on the canvas means.
- [Lesson 7, Watch It Run](../../docs/learn/07-watch-it-run.md#watch-it) records a run of your own and opens it in the viewer.
