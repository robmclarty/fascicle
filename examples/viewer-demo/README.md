# viewer-demo

**What it teaches:** how to produce a trajectory file that has retries, fan-out, and fallbacks, and then open it in the viewer.

**Use this when** you want to see the viewer's run canvas, or you want a sample run with many different shapes to look at.

![The fascicle-viewer run canvas](./screenshot.png)

The flow is deterministic. It has nested sequences, parallel branches, a retry that fails once and then succeeds, a map over a list, and a fallback that recovers from an error. The first command writes the trajectory file. The second serves the viewer on localhost so you can open that run.

## What You Need

Nothing to write the file. No engine, no network, and no model call. The viewer runs on your machine.

## Flow

```text
sequence              a deterministic run with a varied span tree to view
├─ fetch_brief        look up the topic brief and its three sources
├─ explode_sources    pull out the list of sources
├─ parallel           summarize and score the same sources side by side
│  ├─ summaries  map  summarize every source at once
│  │  └─ summarize    summarize one source
│  └─ scores  map     score the sources, at most two in flight
│     └─ score        score one source
├─ to_topic           set the results aside and restart from the topic
├─ retry              up to three attempts with backoff; the second succeeds
│  └─ flaky_enrich    throws on its first attempt, then marks the topic enriched
├─ fallback           recover with a safe default when the primary throws
│  ├─ always_throws   the primary path, which always throws
│  └─ safe_default    the backup, which returns a default brief
└─ finalize           wrap the recovered value in an ok payload
```

## Run

```bash
pnpm exec tsx examples/viewer-demo/main.ts
pnpm fascicle-viewer .trajectory.jsonl
```

The first command writes the trajectory. The second serves the viewer on localhost, where you can open the run.

## Read Next

- [Viewer](../../docs/viewer.md): the run canvas and the other viewer views.
- [Lesson 7: Watch It Run](../../docs/learn/07-watch-it-run.md).
