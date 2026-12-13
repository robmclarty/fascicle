# Images

<!-- cspell:words Menlo Consolas Palatino Antiqua Segoe Neue resvg -->

This folder holds the pictures in Fascicle's docs. They aren't diagrams in the
usual sense. Each one carries an idea through an analogy you already know, so a
reader who skips the prose still leaves with the concept, and a reader who reads
it has something to hang the prose on. A retry is a doll that holds another doll.
A model is a new organ grown onto a spine. If a picture could be redrawn as a row
of outlined boxes with words in them, it hasn't found its metaphor yet.

Two families of picture live here, and they share one palette. Editorial
illustrations sit in the concept docs under `docs/`, and in the READMEs of the
example apps, which draw theirs from `examples/` in this folder. Anatomy plates
sit in the course under `docs/learn/`, one plate to a lesson, and together they
follow one figure as it grows.

## Rules for Every Image

Every image is a hand-written SVG file. It follows these rules so that it
renders the same in a browser, on GitHub in light mode and dark mode, and in a
screen reader.

- The root element carries `role="img"` and `aria-labelledby` pointing at a
  `<title>` and a `<desc>`. The title names the picture. The description says
  the concept in plain words, as you would explain it to someone who can't see
  the page, and it names every API that appears in the picture.
- The `viewBox` is 880 to 960 units wide. Width and height attributes are left
  off, so the image scales to the column it sits in.
- No label is smaller than 13px at 1x. Handwritten labels are 15px or larger,
  because those fonts run small.
- No external fonts, no `<script>`, no animation, and no embedded raster image.
  Filters, patterns, gradients, and `<textPath>` are all fine. The one
  exception to the animation rule is `mycelium.svg`, the picture at the top of
  the README. Its pulses start invisible and stop under
  `prefers-reduced-motion`, so a renderer that ignores animation still draws
  the whole picture.
- A file stays under about 90KB.
- The picture sits on its own card (a filled rectangle with rounded corners),
  so it reads the same on a white page and on GitHub's dark page (`#0d1117`).
  Nothing outside the card is drawn, which leaves the corners transparent.
- No em dashes, in labels or in the description. The prose rules that apply to
  the docs apply to the words in a picture too.
- API names appear in the monospace stack, spelled exactly as they are in code:
  `model_call`, `Step<i, o>`, `retry`. Prose labels never use monospace.

Every fill, stroke, width, dash, font, and font size goes on the element as a
presentation attribute, and a finished file doesn't keep a `<style>` block. Not
every renderer reads CSS the way a browser does. resvg, which draws the SVGs in
Zed's markdown preview, ignores selectors such as `.ink:not([fill])`. A shape
that counted on one for `fill: none` turns into a solid black block, and an arc
meant as an arrow fills into a black arch. An open path with no `fill="none"`
of its own does the same in every renderer.

A `<style>` block that's left behind once the attributes are written does harm
of its own. A CSS class rule beats a presentation attribute, in browsers and in
resvg alike, so a class that stays on an element quietly overrides the color or
width that sits beside it. Delete the block when the drawing is done. Then give
every `<text>` a `font-size` of its own, because a browser that finds none falls
back to 16px, and resvg falls back to 12px.

Two more resvg traps are easy to miss. resvg doesn't honor
`vector-effect: non-scaling-stroke`, so a stroke that sits inside a scaled group
draws as a hairline there, while a browser keeps its weight. Write the width you
want, divided by the scale, on the element instead. resvg also drops a whole
`<text>` element when Iowan Old Style and the monospace stack share it and its
words hold an ff, fi, or fl pair. Split the line into a serif `<text>` and a
mono `<text>`, or put a zero-width non-joiner (`&#x200C;`) between the two
letters, which is what `salvage-foreman.svg` does.

Check each image in two renderers before it ships, a browser and resvg, and
look at both. `pnpm render:svg docs/images/<name>.svg` draws the resvg one as a
PNG under `.check/svg/`, and with no path it draws every picture in this folder. They
should differ only in how they draw the text.

## The Palette

The palette comes from [the mycelium picture](../../mycelium.svg) at the top of
the README. Both families draw from it, and neither adds a color of its own
without a reason that the picture can show.

| Role | Hex | Used for |
| --- | --- | --- |
| Parchment | `#fbf5e2` | editorial card |
| Parchment, deep | `#f3e9cc` | paper grain, second fill |
| Cream | `#fbf0d8` | aprons, labels, highlights |
| Aged paper | `#efe0bd` | plate card |
| Soil, light | `#b89668` | ground, wood |
| Soil | `#8d6c40` | ground, rules |
| Soil, dark | `#5e4424` | hollows, deep shadow |
| Ochre | `#daa05a` | first accent |
| Ochre, dark | `#9a5f1f` | ochre text and line |
| Burgundy | `#a4492e` | second accent, red chalk on plates |
| Burgundy, dark | `#6a2517` | burgundy text and line |
| Sage | `#9aac63` | third accent |
| Sage, dark | `#566532` | sage text and line |
| Ink | `#2c1d10` | editorial outlines and text |
| Sepia ink | `#4a2e17` | plate outlines and text |
| Sepia, mid | `#7a5534` | handwritten notes, leader lines |
| Sepia, faded | `#a8865c` | margin rule, faint marks |

When a picture tells several things apart, give each one an accent and use the
accent's dark shade for its label, so the label and the thing it names share a
color. Ochre, burgundy, and sage are the three accents, in that order of
preference. The dark shades are the only ones that pass contrast as text on
parchment.

## Strokes and Texture

The line should look drawn by a steady hand with a dip pen, not plotted.

- **Outlines** are 1.5 to 1.7 units wide, in ink, with round caps and joins.
  Fine detail is 0.8 to 1 unit wide.
- **Scaled shapes** keep their line weight with a stroke width that's divided
  by the scale and written on each element. resvg doesn't honor
  `vector-effect: non-scaling-stroke`, so a shape that leans on it alone turns
  into a hairline there.
- **Wobble** comes from one filter applied to the drawing (never to the text):
  `feTurbulence` at a base frequency near 0.035, then `feDisplacementMap` at a
  scale of 2.5 to 3.5. It makes straight lines waver and leaves text crisp.
- **Shadow** is hatching, never a gradient: a `<pattern>` of parallel lines
  4 to 5 units apart at roughly 40 degrees, in ink at 35 to 50 percent opacity.
  Plates add cross-hatching for the deepest shadows.
- **Fills** are flat. The only gradients allowed are the paper's own aging on
  plates and the faint grain on cards.
- **Paper grain** is a second copy of the card with a `feTurbulence` filter at a
  base frequency near 0.8, colored brown, at about 10 percent alpha.

## Type

Three font stacks, all of them system fonts:

- **Monospace** for API names: `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`.
- **Serif** for headings, prose labels, plate titles, and key letters:
  `"Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif`.
- **Handwriting** for plate annotations only:
  `"Bradley Hand", "Segoe Print", "Comic Neue", cursive`.

Labels follow a few conventions. An API name is bold monospace at 14 to 19px.
The prose note under it is italic serif at 14px, in sentence case, with no full
stop. A heading on an editorial card is italic serif at 22 to 26px with a
hand-drawn underline in an accent color.

## Editorial Illustrations

An editorial illustration explains one concept from a doc in `docs/`. It starts
with a metaphor from ordinary life or from literature: nesting dolls, a relay
race, a lending library, a scribe with an abacus, a ship's log. It then makes the
API visible inside that metaphor, so each thing in the picture stands for one
thing in the code.

- The card is a rectangle at `x="8" y="8"`, inset 8 units on every side, with
  `rx="20"`, a parchment fill, a grain layer, a 1.4 unit soil-colored border,
  and a second hairline border 9 units inside the first.
- The canvas is 920 units wide and as tall as the picture needs, usually 420
  to 560.
- The main subject is drawn large. Labels sit under or beside what they name,
  never in a legend that the eye has to cross the picture to reach.
- A one-line takeaway in monospace (the code the picture explains) or in serif
  (the idea in words) can close the picture along the bottom.

The reference picture for this family is `retry(adversarial(ensemble(step)))`
drawn as four nesting dolls on a shelf. Every doll shares one outline, drawn
once and placed at four sizes, and every doll wears the same ribbon stamped
`Step<i, o>`. The three larger dolls are opened at the waist, and dashed arrows
show each smaller doll going into the next. The smallest doll is solid and plain
wood, because it's the step that does the work. Each doll's apron carries an
emblem for what it does: a circular arrow for `retry`, a quill crossed with a
magnifying glass for `adversarial`, and a posy of three flowers with one picked
out for `ensemble`.

## Anatomy Plates

The course has a plate for each lesson. The plates are drawn as if from a
Renaissance anatomist's notebook, in the manner of Vesalius and Leonardo: sepia
ink on aged paper, a numbered title in a cartouche, lettered keys on the figure,
and handwritten notes in the margin.

A fascicle is a bundle of fibers, and the plates take that literally. They follow
one creature built from fibers as it grows, a little more of it with each lesson,
so the series reads as a single study.

| Plate | Lesson | The figure |
| --- | --- | --- |
| 0 | Set up your workbench | the bench, laid out with instruments and an empty jar |
| 1 | A step is a function with a name | a single fiber |
| 2 | Steps in a row | fibers joined end to end |
| 3 | Fan out, choose, repeat | a fan of fibers |
| 4 | The spine | a spine of vertebrae, each a bundle of fibers |
| 5 | The model is just another step | the first sense organ (the model) |
| 6 | Going live | nerves running out to the world |
| 7 | Watch it run | an eye that watches |
| 8 | When things break | scar tissue, and healing |
| 9 | Many ways to think | many hands writing |
| 10 | Test without a network | the organ held in a test harness |
| 11 | Build a real tool | the working limb |
| 12 | From a thought to a flow | a dissection of a thought |
| 13 | Grow into the blueprint | the body grown into its house |
| 14 | Give the model hands | hands that use tools |
| 15 | Pause and pick up later | sleep and waking |

Each plate draws what the earlier plates drew, smaller or fainter, and adds its
own new part in full detail. A margin vignette can carry an everyday metaphor for
the lesson's mechanics (on plate 5, a scribe's quill hands a note to an abacus,
because the model reads and the code counts).

### The Plate Frame

Every plate uses the same frame, to the unit, so the plates line up when they're
read in a row.

| Part | Geometry |
| --- | --- |
| Canvas | `viewBox="0 0 920 640"` |
| Paper card | `x="8" y="8" width="904" height="624" rx="16"`, fill `#efe0bd`, a grain layer, a radial aging gradient darkening toward the edges, two or three faint foxing spots, and a 1.2 unit `#8a6536` edge |
| Outer rule | `x="24" y="24" width="872" height="592" rx="4"`, sepia ink, 1.4 units |
| Inner rule | `x="30" y="30" width="860" height="580" rx="2"`, sepia ink, 0.6 units |
| Cartouche | a scroll centred on `x="460"`, its banner spanning `x` 252 to 668 and `y` 38 to 100, with curled ends out to `x` 232 and 688 |
| Plate number | serif capitals, 13px, letter-spaced 0.32em, red chalk, centred at `y="63"`, for example `PLATE V` |
| Plate title | italic serif, 21px, sepia ink, centred at `y="85"`, the lesson's title in sentence case |
| Figure area | `x` 48 to 598, `y` 118 to 566 |
| Margin rule | a dotted line at `x="616"` from `y` 122 to 566, faded sepia |
| Margin vignette | a roundel centred at (754, 210) with radius 80, a second ring 5 units inside, and a two-line handwritten caption at `y` 314 and 334 |
| Margin legend | from `y="356"` to 566, one entry every 42 units: a red chalk key letter at `x="634"`, the API name in bold monospace at `x="656"`, and a handwritten note 18 units below it |
| Footer | italic serif, 13px, mid sepia, at `y="597"`: the lesson reference at `x="48"` and the figure number right-aligned at `x="872"` |

Roman numerals number the plates, so plate 0 is `PLATE 0` and the rest run
`PLATE I` to `PLATE XV`. The footer says `Lesson N: <title in sentence case>` on
the left and `fig. N` (in roman numerals) on the right.

### Keys and Notes

The figure carries capital letters (A, B, C) in bold italic serif, in red chalk,
each joined to the part it names by a thin leader line in mid sepia that starts
a little way off the letter. The margin legend repeats each letter with the API
name and a short note. A short handwritten note can also sit on the figure next
to the part it describes, when the point is worth making where the eye already
is.

Use red chalk for what's new on the plate (the organ, its nerves) and sepia for
what earlier plates already drew.

## File Names

- An editorial illustration lives at `docs/images/<slug>.svg`, where the slug
  names the concept in lowercase words joined by hyphens (`nesting-dolls.svg`,
  `checkpoint-ledger.svg`).
- A course plate lives at `docs/images/learn/plate-NN-<slug>.svg`, where `NN` is
  the two-digit lesson number and the slug names the figure that the plate
  adds (`plate-05-the-first-sense.svg`).
- An illustration for an example app lives at
  `docs/images/examples/<example>.svg`, named for the example's folder.

Reference an image from markdown with a relative path and alt text that says
what the picture shows, the same way the `<desc>` does. Put the caption on the
line after it, in italics, and say in it what the reader should take away:

```markdown
![Nesting dolls that are all the same Step shape](./images/nesting-dolls.svg)

*Every composer returns the same `Step<i, o>` shape it takes in, so any composite fits wherever a step fits.*
```

## Index

Every image in this folder, what it shows, and the page that uses it.

The website uses six of these pictures as well, and it keeps its own copies in
`site/images/`, because the Pages workflow publishes only `site/`. They're
`coachman.svg`, `nesting-dolls.svg`, `leaf-arm-spine-creature.svg`,
`plug-adapters.svg`, `knocks-on-a-door.svg`, and `fuse-box-house.svg`. When you
change one of those six, copy it over again, or the site keeps the old picture.

### Illustrations in the Docs

| File | What it shows | Used in |
| --- | --- | --- |
| [`mycelium.svg`](../../mycelium.svg) | three mushrooms (`model_call`, `step`, and `parallel`) fruiting from one mycelium, so every part is a `Step<i, o>` and every thread is a composition | the top of [README.md](../../README.md) |
| [`coachman.svg`](./coachman.svg) | one plan run two ways: a stagecoach on a straight `sequence` road that hitches two more horses at a `parallel` post, above a bareback rider whose horse wanders off to ask wild horses, loops back, and gets there eventually for more coins | [README.md](../../README.md), after the 60-second tour |
| [`two-towns-one-bridge.svg`](./two-towns-one-bridge.svg) | the composition layer and the engine layer as two towns, with `model_call` as the one bridge between them | [concepts.md](../concepts.md#two-layers) |
| [`nesting-dolls.svg`](./nesting-dolls.svg) | `retry`, `adversarial`, `ensemble`, and `step` as nesting dolls, each stamped `Step<i, o>` | [concepts.md](../concepts.md#step-as-value) |
| [`retry-timeout-fallback.svg`](./retry-timeout-fallback.svg) | a track meet for `retry`, `timeout`, and `fallback`, above two timelines that show why the nesting order matters | [composition.md](../composition.md) |
| [`memento-scroll.svg`](./memento-scroll.svg) | an oracle who remembers nothing and reads a longer scroll on every request | [what-a-harness-does.md](../what-a-harness-does.md#one-request-the-whole-conversation) |
| [`restaurant-pass.svg`](./restaurant-pass.svg) | a kitchen pass where the chef calls for tools, a runner carries each ticket, and `max_steps` caps the rail | [what-a-harness-does.md](../what-a-harness-does.md#the-loop) |
| [`cost-staircase.svg`](./cost-staircase.svg) | twenty turns as a staircase of scrolls, with the prompt cache covering everything but each new end | [what-a-harness-does.md](../what-a-harness-does.md#what-a-turn-costs) |
| [`odysseus-guards.svg`](./odysseus-guards.svg) | a castle whose walls (`tools`, `input_schema`, `needs_approval`) stop the model's calls, with the island as the backstop | [what-a-harness-does.md](../what-a-harness-does.md#guarding-the-hands) |
| [`relay-baton-padlock.svg`](./relay-baton-padlock.svg) | two runners and one padlocked baton, where only the key cut from the current version opens it | [durable-runs.md](../durable-runs.md) |
| [`train-at-signal.svg`](./train-at-signal.svg) | a train sent back to the depot on resume, passing checkpointed stations free and paying at the rest | [human-in-the-loop.md](../human-in-the-loop.md) |
| [`sealed-envelope-gate.svg`](./sealed-envelope-gate.svg) | a gate that seals its result in the store before it asks, and the `no_store` failure when it has nowhere to put it | [human-in-the-loop.md](../human-in-the-loop.md) |
| [`one-winner-ticket.svg`](./one-winner-ticket.svg) | eight writers racing for one versioned ticket, and exactly one winning it | [testing.md](../testing.md) |
| [`three-doors.svg`](./three-doors.svg) | a cottage with three ways in: ACP through the door, MCP through the window, and A2A through the mail slot | [protocols.md](../protocols.md) |
| [`switchboard-relay.svg`](./switchboard-relay.svg) | a switchboard operator relaying a child agent's calls to the editor and pulling every plug at close | [acp-relay.md](../acp-relay.md) |
| [`dry-cleaning-ticket.svg`](./dry-cleaning-ticket.svg) | a dry cleaner's where the claim ticket is the task id and the rack of coats is the run store | [a2a.md](../a2a.md#a-task-is-a-durable-run) |
| [`doorman.svg`](./doorman.svg) | a doorman, `web_fetch`, who checks the address once and bars the loopback and metadata doors | [web.md](../web.md) |
| [`plug-adapters.svg`](./plug-adapters.svg) | one laptop plugged in three ways, for the `ai_sdk`, `native`, and `external` kinds, where `claude_cli` is the concierge | [providers.md](../providers.md#three-integration-depths) |
| [`salvage-foreman.svg`](./salvage-foreman.svg) | a foreman who files the tool calls that a model wrote into its text, awake under `ollama` and asleep under `openai` | [providers.md](../providers.md) |
| [`coat-check-cache.svg`](./coat-check-cache.svg) | prompt caching as a coat check, and the `cache_miss` when a router sends a turn to another cloakroom | [providers.md](../providers.md#prompt-caching) |
| [`knocks-on-a-door.svg`](./knocks-on-a-door.svg) | `DEFAULT_RETRY` as four knocks with growing gaps, a `Retry-After` sign, and no knocking once `on_chunk` hears a word | [configuration.md](../configuration.md#retry-policy) |
| [`leaf-arm-spine-creature.svg`](./leaf-arm-spine-creature.svg) | a creature with a `chain` spine, `retry` and `ensemble_step` arms, and model calls as its glowing fingertips | [leaf-arm-spine.md](../leaf-arm-spine.md) |
| [`fuse-box-house.svg`](./fuse-box-house.svg) | the blueprint's standard layout as a house, with one fuse box where `create_engine` is called | [blueprint.md](../blueprint.md#the-standard-layout) |
| [`pneumatic-tubes.svg`](./pneumatic-tubes.svg) | a tube post office where `run_stdio` sends one result up stdout, chatter down stderr, and a lamp shows the exit code | [embedding-under-a-harness.md](../embedding-under-a-harness.md) |
| [`flight-recorder.svg`](./flight-recorder.svg) | a flight recorder whose two tracks become the run canvas and the turn inspector, with the voice track kept under `capture: 'turns'` or `'wire'` | [viewer.md](../viewer.md) |
| [`walled-garden.svg`](./walled-garden.svg) | the workspace as a walled garden, with `run_command` walking out an open gate and `web_fetch` crossing only to public hosts | [SECURITY.md](../../SECURITY.md) |
| [`ratchet.svg`](./ratchet.svg) | the baseline as a ratchet that lets a fix through, catches a new finding, and lifts only for a deliberate re-baseline | [CONTRIBUTING.md](../../CONTRIBUTING.md#the-baseline) |

### Plates in the Course

| File | What it shows | Used in |
| --- | --- | --- |
| [`plate-00-the-bench.svg`](./learn/plate-00-the-bench.svg) | the clone as a bookcase beside the workbench where you build | [lesson 0](../learn/00-set-up.md) |
| [`plate-01-a-fiber.svg`](./learn/plate-01-a-fiber.svg) | a single fiber, one way in and one way out | [lesson 1](../learn/01-a-step.md) |
| [`plate-02-fibers-in-a-row.svg`](./learn/plate-02-fibers-in-a-row.svg) | fibers coupled end to end under the `describe.diagram` plan | [lesson 2](../learn/02-steps-in-a-row.md) |
| [`plate-03-the-fan.svg`](./learn/plate-03-the-fan.svg) | `parallel`, `branch`, and `map` as three studies of fibers | [lesson 3](../learn/03-fan-out-choose-repeat.md) |
| [`plate-04-the-spine.svg`](./learn/plate-04-the-spine.svg) | a `chain` as a spine with one named binding per vertebra | [lesson 4](../learn/04-the-spine.md) |
| [`plate-05-the-first-sense.svg`](./learn/plate-05-the-first-sense.svg) | the model as the first sense organ, reading and writing at two vertebrae | [lesson 5](../learn/05-the-model-is-a-step.md) |
| [`plate-06-nerves-out.svg`](./learn/plate-06-nerves-out.svg) | nerves from `engine.ts` out to every provider, with one lit | [lesson 6](../learn/06-going-live.md) |
| [`plate-07-the-eye.svg`](./learn/plate-07-the-eye.svg) | an eye that records a run as a trajectory ribbon | [lesson 7](../learn/07-watch-it-run.md) |
| [`plate-08-scar-tissue.svg`](./learn/plate-08-scar-tissue.svg) | `retry`, `timeout`, `fallback`, and a guard wrapped around a leaf, and `error_path` following the scar | [lesson 8](../learn/08-when-things-break.md) |
| [`plate-09-many-hands.svg`](./learn/plate-09-many-hands.svg) | five hands writing one tune in five notations, all one `Step<string, string>` | [lesson 9](../learn/09-many-ways-to-think.md) |
| [`plate-10-the-simulator.svg`](./learn/plate-10-the-simulator.svg) | the flow in a flight simulator, with only the sky painted | [lesson 10](../learn/10-test-without-a-network.md) |
| [`plate-11-the-working-limb.svg`](./learn/plate-11-the-working-limb.svg) | a `loop` as an elbow that bends round until the guard is satisfied | [lesson 11](../learn/11-build-a-real-tool.md) |
| [`plate-12-anatomy-of-a-thought.svg`](./learn/plate-12-anatomy-of-a-thought.svg) | a paragraph dissected into a spine of leaves | [lesson 12](../learn/12-from-a-thought-to-a-flow.md) |
| [`plate-13-the-house-grows.svg`](./learn/plate-13-the-house-grows.svg) | the app as a cabin that gains rooms only when it needs them | [lesson 13](../learn/13-grow-into-the-blueprint.md) |
| [`plate-14-hands-and-tools.svg`](./learn/plate-14-hands-and-tools.svg) | tools hung behind a counter, with `write_note` locked behind approval | [lesson 14](../learn/14-give-the-model-hands.md) |
| [`plate-15-sleep-and-waking.svg`](./learn/plate-15-sleep-and-waking.svg) | a durable run that sleeps with a bookmark and wakes in another process | [lesson 15](../learn/15-pause-and-pick-up-later.md) |

### Illustrations for the Examples

| File | What it shows | Used in |
| --- | --- | --- |
| [`newsroom.svg`](./examples/newsroom.svg) | the newsroom floor, with desks as arms, lit lamps as leaves, and one `chain` overhead | [examples/newsroom](../../examples/newsroom/README.md) |
| [`ensemble-judge.svg`](./examples/ensemble-judge.svg) | three judges holding up scores, and `ensemble` keeping every card beside the winner | [examples/ensemble-judge](../../examples/ensemble-judge/README.md) |
| [`red-green-refactor.svg`](./examples/red-green-refactor.svg) | a traffic light for red, green, and refactor, with the new test locked under glass | [examples/red-green-refactor](../../examples/red-green-refactor/README.md) |
| [`adversarial-build.svg`](./examples/adversarial-build.svg) | a boxing ring where `build` and `critique` go round after round until `accept` calls it | [examples/adversarial-build](../../examples/adversarial-build/README.md) |
| [`change-triage.svg`](./examples/change-triage.svg) | an airport security belt where detectors scan first and the score floor pegs the dial | [examples/change-triage](../../examples/change-triage/README.md) |
| [`pr-improve.svg`](./examples/pr-improve.svg) | a repair garage for the reviewer, pragmatist, builder, and build reviewer | [examples/pr-improve](../../examples/pr-improve/README.md) |
| [`amplify.svg`](./examples/amplify.svg) | a bakery where each loaf passes a syntax check and a locked gate before the metric times it | [examples/amplify](../../examples/amplify/README.md) |
| [`acp-agent.svg`](./examples/acp-agent.svg) | an operator's desk with three dials for the mode, model, and effort pickers | [examples/acp-agent](../../examples/acp-agent/README.md) |
