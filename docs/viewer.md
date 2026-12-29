# Viewer

A small dashboard that ships in the `fascicle` package and shows you a Fascicle run as it executes, or
after the fact. It reads the trajectory you already log, over either of two
transports (file-tail and HTTP push), and draws the flow as a run canvas, a
picture where the composition is dim geometry and the run is amber light that
moves through it. Localhost only, no auth.

It's a debugging tool, and nothing about it reaches your source code. You keep
using `filesystem_logger` (or, opt-in, `http_logger`) exactly as you do today,
and the viewer is a separate process that reads what you already write. The
canvas ships compiled inside the package, so running it stays one command with
nothing for you to build.

![A flight recorder replaying a run](./images/flight-recorder.svg)

*The viewer replays one trajectory on two tracks, with the canvas showing what ran and the turn inspector showing what was said.*

## Quickstart

### File Tail

```bash
# terminal 1: generate a demo trajectory (no engine, no API key)
pnpm exec tsx examples/viewer-demo/main.ts

# terminal 2: point the viewer at the JSONL file
pnpm fascicle-viewer .trajectory.jsonl
# → http://127.0.0.1:4242
```

That `pnpm fascicle-viewer` form is for a checkout of this repo, where a root
script runs the viewer. (`node dist/bin/fascicle-viewer.js` does the same once
the repo is built.) In a project that installs `fascicle`, the bin is linked
for you, so run `pnpm exec fascicle-viewer .trajectory.jsonl` instead. The
rest of this page writes the installed form, and you can swap in the
repo form when you work here.

[`examples/viewer-demo/main.ts`](../examples/viewer-demo/main.ts) writes
`.trajectory.jsonl` through `filesystem_logger`, and any flow of your own that
logs to a file works the same way. If you'd rather not install anything,
`pnpm dlx --package=fascicle fascicle-viewer .trajectory.jsonl` gets you a
one-off run.

The viewer tails the file with `fs.watch`, parses each new line through
`parse_trajectory_event` (exported from `fascicle`), and pushes the parsed
events to your browser over SSE. It works on a finished run too, so point it at
any old `.jsonl` and you get the whole file folded into the completed run.

The path doesn't have to exist when the viewer starts, and neither do the
directories above it, so you can start the viewer before the run that writes
the file. When something replaces the file, by renaming it away or by moving
its whole directory, the viewer reads the new file from its first line.

### Native Mac App

If you have a checkout of this repo and a Mac that runs macOS 14 or later,
you can open the same file in a SwiftUI app. You'll need Swift 6 to build it.

```bash
pnpm viewer:native .trajectory.jsonl
```

The app reads the file itself, so you can close the terminal that launched
it. If you leave off the path you can drop a file on the window or press
Command-O. The app keeps reading as the file grows. For a run that sends
events over HTTP, use the browser viewer below.

Say you want to know why a step that failed didn't kill the run. Pick the
run in the sidebar and click the red bar to read the error. Each attempt
gets its own row, so you can see when the next one started and how long
it took. Right-click a bar and choose Show Related Events to find the
events that mention its span. Switch to Events to search all the JSON that the logger wrote.
Drag the slider back to see what had happened up to that point. Latest
takes you back to the end.

To keep a copy that you can open from Finder, run `pnpm viewer:native --build`
and copy `native/.build/Fascicle Viewer.app` to Applications. The app stays
out of the npm package. If you have Xcode installed, you can run the tests
with `pnpm viewer:native --test`.

### HTTP Push (Low-Latency, Opt-In)

Use this when you want a live attach with no latency at all, when you're
developing remotely and can't reach the file, or when a flow runs long inside a
container:

```ts
import { http_logger } from 'fascicle/adapters'

await run(flow, input, {
  trajectory: http_logger({ url: 'http://localhost:4242/api/ingest' }),
})
```

Then run the viewer in listen-only mode:

```bash
pnpm exec fascicle-viewer --listen
```

`http_logger` drops events on a transport error, so your flow doesn't wait on
the dev tool being up. Without `--listen`, the viewer doesn't mount
`/api/ingest` at all, so one that only tails a file takes no posts. Pass a path
and `--listen` together to take both.

## The Run Canvas

The canvas is structure first. The first event of every observed run is
`flow_structure`, the `describe.json` tree of your flow (see
[concepts.md](./concepts.md#what-gets-recorded)), so the canvas draws the whole
composition before a single step runs. You see dim dashed lines for whatever
hasn't executed, a puck and a name for each node, and the group labels that sit
over the composites. A run that has produced nothing yet still shows its full
shape.

If the flow is too big to fit in your window, you can scroll across it or
drag it with the mouse. The header and the scrubber stay put. When a new
run starts, you're back at the first step.

A name is the one that you gave the step or the composer, in its `name`
option, and the id when you gave none, and a group label reads the same way in
capitals, so a loop named `draft_until_clean` is labelled `DRAFT_UNTIL_CLEAN`.
Each place in the flow keeps its own count, even where two steps share an id,
as the `output` step that closes every chain does.

From there the spans move the light. A span that opens lights its puck amber and
marches a dashed marquee along the segment that's being traversed, and a span
that closes leaves that segment a traversed grey. Amber is the one accent, and
it carries a single meaning, that the run is alive there right now. Parallel
branches light more than one puck at once, which is legitimate, and the glow
budget is per element (one halo per active puck) so a wide fan never washes the
canvas out.

A few shapes carry their own grammar:

- **Retry** draws as a loop in the line. A spent attempt is a solid grey half
  with a small ✕, the live attempt is the amber half, and the exit stays dashed
  until an attempt earns it.
- **Fallback** draws as a bypass basin under the spine, its two paths labelled
  `STEP · PRIMARY` and `STEP · BACKUP`, and the light reroutes through the
  backup when the primary fails.
- **A scar** is a terminal failure. The puck ring breaks into dashed arcs, a
  small ember ✕ orbits it, the name dims, and the dead segment past it stays
  unbuilt. The scar count surfaces once in the header.
- **Map instances** render as perpendicular ticks on the branch, one per
  iteration. At scale the ticks become a ruler comb, a failure keeps its slot
  as an ✕, and only the running window glows amber.

Ember `#E2503E` shows up only as those small failure marks and counts.
Everything that isn't alive-now amber or failure ember is drawn in the white
family, and hierarchy is opacity rather than added color. The header names the
run (its id truncated to eight characters), a status chip while the app follows
the newest event, and the run's running totals on the right,
`T+130MS · 1 RETRY ABSORBED · SCARS 0 · $0.0000`. Cost under a cent shows four
decimals, and a cent or more shows two.

A run whose model turns used a prompt cache gets one more stat before the
cost, `CACHE 87%`, the share of the run's input tokens that came back from the
cache, summed from every turn's `response_received`. It appears once any turn
read or wrote cache tokens, so a run that only wrote reads `CACHE 0%`, and a
run that never cached shows none. When the run recorded a `cache_miss` (a turn
that read nothing from the cache right after one that had cached), the count
follows it as `2 MISSES`. A miss isn't a failure, so its numeral stays in the
white family. [providers.md](./providers.md#prompt-caching) says what causes
one.

The chip reads LIVE while the run is going. Once the run's `run_end` arrives,
it says how the run ended (DONE, FAILED, ABORTED, or SUSPENDED), so a finished
run never looks like it's still live. Whatever the run did, the chip reads
CONNECTING or OFFLINE while the event stream isn't open, because nothing new
can reach the canvas until the stream is back.

The marquee, the halo pulse, and the LIVE dot are the only looping motion, and each one
respects `prefers-reduced-motion`, so a reader who asks for less motion gets a
static glow in place of the animation.

## Replay and the Scrubber

Say you're looking at the end of a long run and you want to go back a few
seconds. While the viewer reads the run it keeps a few copies of the state
of the canvas along the way. When you scrub back, it picks up at the last
copy before the point you chose and plays the events in between. It applies
each event the same way it did when it first arrived, so you see what you
would have seen if you'd been watching the run live.

A time spine runs along the bottom margin in the canvas's own line grammar. It's
traversed grey behind the playhead, dim dashed ahead, a small ember ✕ at each
failure's timestamp, and one amber point for the playhead itself. The header
totals reduce from the same prefix as the canvas, so `T+`, retries absorbed,
scars, and cost stay honest at every position you scrub to.

Scrub off the live edge during a live run and the LIVE chip becomes REPLAY (in
the white family, never amber), the clock freezes at the folded prefix's own
`T+`, and a `RETURN TO LIVE` control re-attaches to the edge. Because the glow
always follows the playhead, amber never lives in two timelines at once.

The scrubber's drawn line is thin, but its hit target isn't, because a 24px band
gives your pointer the room it needs. The keys that move it are these:

- **←** and **→** step one event.
- **Shift+←** and **Shift+→** step one second.
- **Home** rewinds to T+0.
- **End** returns to the live edge.
- **Space** moves the run forward: play, pause, or one beat while stepping.

The spine can also shade itself by activity. A `DENSITY` dial in the playback
cluster draws a white-family band behind the spine that brightens where the
events crowd together, which is how map activity at scale reads on the
timeline. The band sits under the failure marks, so every ✕ stays legible, and
the playhead stays the strip's only amber. It's off by default, and the choice
you make persists in `localStorage`, so the viewer remembers it across
sessions.

Opening a finished `.trajectory.jsonl` with no live producer is the same path.
The client folds the whole file over `/api/trajectory`, renders the completed
run, and then follows SSE, which has nothing left to add for a file that's
done. The chip says how that run ended rather than LIVE, even though the
stream stays open.

## Play Mode

Play mode is the showcase path, the one for demo videos and talks. Press play
at T+0 and the canvas performs the run. Light enters at the first node, the
geometry builds as the run traverses it, the retry absorbs, and the terminus
resolves. It eases exactly as a live run does (the same marquee, the same halo
fades), because it's the same fold on a clock rather than a second render path.

Two dials make a long run watchable:

- **Speed** cycles 1x, 2x, and 3x, replaying events on their real timestamp
  deltas divided by the multiplier.
- **Compression** (on by default) caps the wall-clock cost of any single
  inter-event gap at about two seconds, which collapses the dead air inside a
  long model call while dense bursts keep their real pacing. During a capped
  gap the header `T+` visibly accelerates, so the fast-forward stays honest. A
  ten-minute run plays as a performance of a minute or two.

Under both dials sits a floor. No gap between two distinct moments plays
shorter than a second of wall time at 1x (500ms at 2x, 333ms at 3x), so a run
whose steps finish in tens of milliseconds, like the demo's 196ms, still
performs as beats you can read rather than a flash. Events that share a
timestamp still land together, which is how a parallel fan-out keeps lighting
at once. Inside a floored gap the header `T+` visibly slows, the mirror of
compression's acceleration, so the slow-motion stays as honest as the
fast-forward.

A loop toggle repeats the run for booth-style playback. While a performance
runs with the cursor idle, the controls and the scrubber fade after a couple of
seconds, so your screen recording shows only the canvas.

## Step Mode

When you want to read a run rather than watch it, the `STEP` dial hands it to
your hands. Engaging it parks the clock and opens the walk at T+0, and the
leading chip relabels from `PLAY` to `NEXT`. Every press of that chip, or of
the space bar, advances the canvas by one beat and stops there. Nothing moves
again until you ask it to, so you can talk over a run, or read a node's card,
for as long as you like.

A beat is one moment of run time, meaning every event sharing a timestamp. The
walk lands on exactly the positions a performance passes through, so stepping
and playing show the same canvas at the same place, and a parallel fan-out
lights its branches in one press rather than dribbling them out. Two presses
can both read the same `T+` when a burst of events shares a millisecond, which
is the run being honest about how little time passed.

Turning the dial back off leaves the playhead where the walk stopped, so you
can step into an interesting moment and then press play to watch the rest.

## Turn Inspector

When a model call runs with `capture` on (see
[configuration.md](./configuration.md#generate-options)), its trajectory holds
what each turn sent the model and what came back, and the canvas lets you read
it. A node whose calls captured turns wears a small badge under its meta line,
such as `3 TURNS`. Click the badge, or press Enter on it, and the turn
inspector opens as a drawer on the right side of the canvas. The flow refits
into the space that's left beside the drawer, so you can still reach every
other badge, and clicking one of them moves the drawer to that node.

The drawer lists the node's turns, one row to a turn, with its step, the tokens
that went in and came out, and its cache hit when the turn read or wrote the
prompt cache. It opens on the newest turn, which carries the whole conversation
so far, and you can click any other row to read that one instead. On the left
you see the request that the selected turn sent: the system prompt, the tool
names, and then every message by role. A call's input and a tool's result read
as JSON, and a tool result that went back flagged `is_error` carries the ember
✕. On the right you see the reply that the provider returned, in the order that
it sent the parts. Long content folds to its first few lines, and the control
under it tells you how much it hides.

`COPY TURN` copies the selected turn as JSON in the `CapturedTurn` shape, which
is what `replay_turn` takes, so you can paste it into a script, change whatever
you want to test, and send the turn again (see
[api-reference.md](./api-reference.md#rebuilding-and-replaying-a-captured-turn)).
`CLOSE` shuts the drawer, and so does Escape while your focus is inside it.

The inspector reads your events the way `captured_turns` does. It folds each
call's deltas back into the whole request that each turn sent, and it leaves
out a turn whose request never reached the log (one that your redactor
dropped, say) until the call sends a whole array again. If your log was cut off
before a call's first turn, you see no badge for that call, since the call's
settings and tools went with it. The drawer reads `request_sent` and
`response_received`, so under `capture: 'wire'` you see the same turns, and
each exact body stays in the log as `request_wire`. It also reads the prefix
that the canvas folds, so when you scrub back, you see only the turns that the
canvas has reached.

## The Compiled App

The canvas is a compiled Solid app, built by Vite and served as static assets
by the same `node:http` server that carries the API. It ships prebuilt in the
package (under `dist/viewer-app/`), so nothing about installing or running the
viewer asks you to build it.

Two properties are load-bearing, and `pnpm check:all` holds both:

- **The runtime dependency list stays empty.** The whole frontend stack is
  devDependencies, and the shipped artefact is plain static files, so a program
  that installs `fascicle` for its composition layer pays nothing for the
  viewer.
- **The bundle is offline.** It makes no network requests at runtime, so no
  CDN, no Google Fonts fetch, and no telemetry. Sora and Spline Sans Mono are
  vendored as latin-subset WOFF2 beside their OFL license files, and a test
  greps the built assets for external URLs.

If you're working on the viewer itself, `pnpm viewer:app` rebuilds the bundle
(add `:watch` to rebuild on save), and the packaging gate holds the compiled
size to a budget.

## CLI

```text
fascicle-viewer <path>             tail a JSONL file
fascicle-viewer --listen           accept HTTP push only
fascicle-viewer <path> --listen    both producers feed the same broadcaster

  --listen        accept HTTP push on /api/ingest (off unless set)
  --port <n>      port (default 4242)
  --host <h>      bind host (default 127.0.0.1; a non-loopback host warns)
  --buffer <n>    ring-buffer size (default 1000)
  --no-open       do not open the browser
  --help          show this message
```

## HTTP Surface

| Route             | Method | Purpose                                        |
| ----------------- | ------ | ---------------------------------------------- |
| `/`               | GET    | the compiled canvas app                        |
| `/api/events`     | GET    | `text/event-stream` of trajectory events       |
| `/api/trajectory` | GET    | full run history as NDJSON (the file, or ring) |
| `/api/snapshot`   | GET    | JSON dump of the ring buffer                   |
| `/api/ingest`     | POST   | newline-delimited events from `http_logger`    |
| `/api/health`     | GET    | `{ ok: true }`                                 |

`/api/ingest` exists only on a viewer that takes posts, which is the CLI under
`--listen` and `start_viewer` unless you pass `ingest: false`. It reads
`application/x-ndjson` and nothing else, so any other content type gets a 415,
and a body over 8 MB gets a 413. `http_logger` sends one event a request with
that content type, so it meets neither limit.

SSE clients reconnect with `Last-Event-ID` and the server replays anything past
their cursor that's still in the ring buffer. The canvas folds
`/api/trajectory` for the whole run on load, then follows `/api/events` from the
cursor that route names, so the history and the live tail never double-count.

What if you leave a tab open and restart the viewer? Event 42 on the new
server might belong to a different run. The `x-fascicle-stream` header
that comes with the history tells the tab which stream it's reading. The
tab passes that id to `/api/events` in the `stream` query parameter. If
the id has changed, the server sends a `reset` event and the tab loads the
history again. With HTTP push alone, the new server can only give you the
events that it's received since it started.

## Programmatic Embed

```ts
import { start_viewer } from 'fascicle/viewer'

const handle = await start_viewer({ path: '.trajectory.jsonl', port: 4242 })
// ...
await handle.close()
```

`start_viewer` mounts `/api/ingest` unless you pass `ingest: false`, which is
what the CLI does when you leave off `--listen`.

## Serving under a Path

The canvas asks for its assets, its history, and its event stream relative to
the page, so it works at any path that ends in a slash, not only at `/`. A host
that frames the canvas inside an app of its own can serve it under a path such
as `/viewer/<id>/`, behind that app's own auth, by proxying that path, with the
prefix stripped, to a viewer that's bound to loopback. The viewer never sees
the prefix, so the proxy owns two things.

- **The trailing slash.** A page at `/viewer/<id>` resolves its relative URLs
  against `/viewer/`, one level too high, so redirect it to `/viewer/<id>/`.
- **The `Host` header.** A viewer that's bound to loopback answers only a
  loopback `Host` (see [Security](#security)), so the proxy has to send the
  viewer's own address, such as `127.0.0.1:4242`, rather than the name that the
  browser used.

The proxy should also pass `/api/events` through as it arrives, since a proxy
that buffers the response holds the live tail back. The viewer sends
`x-accel-buffering: no`, which is enough for nginx.

### Mounting the Handler

A host that can import `fascicle/viewer` doesn't need the proxy or the second
process. `create_viewer_handler` returns the request handler that
`start_server` puts on its socket. It takes the `broadcaster`,
`trajectory_path`, `app_dir`, `ingest`, and `follow_links` that `start_server`
takes, and a `base_path` to mount under. A host whose trajectories sit where
another process can write should pass `follow_links: false` to both the
handler and the tail, as [Security](#security) explains.

```ts
import { createServer } from 'node:http'
import { create_broadcaster, create_viewer_handler, start_tail } from 'fascicle/viewer'

const broadcaster = create_broadcaster({ buffer: 1000 })
start_tail({ path: trajectory_path, on_event: (event) => broadcaster.emit(event) })
const viewer = create_viewer_handler({
  broadcaster,
  trajectory_path,
  ingest: false,
  base_path: `/viewer/${run_id}`,
})

createServer((req, res) => {
  if (!signed_in(req)) return refuse(res)
  if (viewer(req, res)) return
  res.statusCode = 404
  res.end()
}).listen(8080)
```

The handler returns true once it has answered. It returns false, and leaves
the response alone, for a request that it doesn't serve: a path outside
`base_path`, a route that the API doesn't claim, or a file that the canvas
doesn't ship. The host answers those itself. A request for the bare
`/viewer/<id>` gets a redirect to `/viewer/<id>/`, so the trailing slash is
taken care of. The handler checks no `Host`, because only `start_server` knows
the address that it's bound to, so the host's own auth decides who reaches
the canvas.

## Metrics and Dashboards

The viewer is the live picture of one run. For aggregates across many runs
(token counts, cost, latency histograms, a clickable trace tree), the same
trajectory feeds an OpenTelemetry bridge and a Grafana dashboard, covered in
[grafana.md](./grafana.md). The viewer and the dashboard read the one event
stream, so nothing gets instrumented twice.

## Security

Localhost only by default. `--host 0.0.0.0` is allowed, but the CLI warns you
first, because the dashboard has no auth and shows whatever is in your
trajectory stream. Don't bind it to a public interface.

Bound to a loopback name (`127.0.0.1`, `localhost`, or `::1`), the server
answers only a request whose `Host` header names one of those three, whatever
the port, and answers 403 to anything else. That's what stops DNS rebinding,
where a web page points a domain of its own at 127.0.0.1 and reads your prompts
and outputs from inside your browser. So open the viewer by one of those names,
not by another hostname that happens to reach your machine. A proxy that serves
the canvas under a path of its own has to send one of those names too, as
[Serving under a Path](#serving-under-a-path) describes. A viewer bound to
any other address checks no `Host`, since anyone who can reach it can read it
anyway. Ingest takes only `application/x-ndjson`, which a page on another
origin can't post without a preflight that the viewer never grants.

The viewer follows a link at the trajectory's path, which is what you want for
a `latest.jsonl` that points at the newest run. It's not what you want when the
directory that holds the trajectory is one that another process can write to.
A host can check the path before it starts a viewer, but the check doesn't
hold for long, because the tail and `/api/trajectory` open the path again on
every read. A link that's swapped in afterwards, such as a `trajectory.jsonl`
that points at `~/.ssh/id_ed25519`, gets read and served to whoever holds the
viewer's URL.

Pass `follow_links: false` to `start_viewer`, `start_tail`, or
`create_viewer_handler` to close that. The viewer then opens the trajectory
with `O_NOFOLLOW`, which makes a link at the path fail to open rather than be
followed. It checks the file that it opened, not the path, and reads it only
when it's a regular file with no other name. A hard link that's planted at the
path is the very file that it names, which no check for a link can see, so a
file with a second name is refused as well. The tail reports a refusal to
`on_io_error` and waits for a file that it can read, as it does for a missing
one, and `/api/trajectory` serves the ring, as it does when there's no file.

Only the last name in the path is covered. A directory above the file is still
followed, since Node has no way to open a path one directory at a time, so a
host that needs more keeps checking those directories itself. On a platform
that has no `O_NOFOLLOW`, which is Windows, `follow_links: false` throws rather
than follow a link quietly.
