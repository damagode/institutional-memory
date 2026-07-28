# Tirma — the interface

The web front end for the coaching agent. A personal trainer that remembers,
with the memory store on screen and the athlete drawn from it.

Built by team **Tirma**. Brand tier **TAM-50**, piece type **proto** — see
[`tam-decision.yml`](./tam-decision.yml) for every brand decision and its
justification.

```
┌─────────────────────────────────────────────────────────────────────┐
│ TIRMA  Personal Trainer Agent   Athlete ▾   agent · store   ● Live  │
├───────────────┬─────────────────────────────────┬───────────────────┤
│ Sessions      │ Conversation                    │ Context           │
│               │                                 │                   │
│ · this one    │  You: my left knee hurt…        │   [pixel athlete] │
│ · last week   │  ▏memory read  /injuries.md     │   Marco Ferreira  │
│ · intake      │  Tirma: knee is now flagged…    │   ▓▓▓▓░░ SOLID    │
│               │  ▏memory written /injuries.md   │   wraps · sleeves │
│               │                                 │  ─────────────────│
│               │  [ tell Tirma how it went ]     │   Memory store    │
│               │                                 │   · injuries.md   │
│               │                                 │   · equipment.md  │
├───────────────┴─────────────────────────────────┴───────────────────┤
│ ⌗ An initiative by The Agile Monkeys                                │
└─────────────────────────────────────────────────────────────────────┘
```

## Run it

Both commands from the repository root.

With the real agent — needs a workspace API key:

```bash
ANTHROPIC_API_KEY="sk-ant-..." uvicorn api.main:app --reload
```

Without one, on the scripted coach:

```bash
TIRMA_DEMO=1 uvicorn api.main:app --reload
```

Then open <http://127.0.0.1:8000/>. The REST API and its docs are unchanged and
still at `/docs`.

`?intro=0` skips the brand intro, which is what you want while developing.

## What the athlete is

The pixel figure is not decoration and it is not random. Everything about it is
read out of the client's memory store by
[`api/ui_state.py`](../api/ui_state.py):

| What you see | Where it comes from |
| --- | --- |
| Build, from Twig to Absolute Unit | dated sessions the coach logged in a training-log or programme entry |
| Plates on the bar | the tier, so a stronger athlete lifts more |
| Wrist wraps, knee sleeves, elbow sleeves, shoulder tape | an **injury** entry naming that body part |
| Lifting belt | deadlifts, heavy squats or a lower back note |
| Headband | conditioning or a running goal in the plan |
| Shades | a personal record on file |
| Coffee, bottle, notebook, banana, towel, chalk, the cat | the small human details in profile and preference entries |

Two rules make this honest rather than cosmetic:

- **A constraint stays in force until something clears it.** The same rule the
  coach's system prompt runs on. Clearing is resolved per section, so a file
  holding wrist + knee + lower back can close one and keep the other two.
- **A partial clearance clears nothing.** "Cleared for neutral grip up to 16 kg,
  loaded wrist extension still contraindicated" keeps the wraps on. Reading a
  partial clearance as a general all-clear is exactly the failure the agent is
  built to avoid, so the drawing must not commit it either.

Clicking a trait chip finds the memory entry that put it there.

## Where things live

```
api/
  main.py           their REST API · edited only to mount this interface
  coach.py          Managed Agents: sessions, memory stores, SSE   (theirs)
  registry.py       one client → one memory store                 (theirs)
  ui.py             the endpoints this interface calls
  ui_state.py       memory → athlete. Pure functions, no network
  ui_demo.py        DemoCoach — same interface as Coach, no API key
  conversations.py  chat scrollback, JSON-backed
ui/
  index.html
  sprite-lab.html   every tier, pose and accessory at a readable size
  static/css/       tokens.css = the TAM layer + the Tirma palette
  static/js/        avatar.js = the sprite · app.js = the app · icons.js = Carbon
  static/brand/     Tirma wordmark, mark, favicon
  static/fonts/     IBM Plex Mono + Sans, woff2, under the OFL
```

Two things worth knowing before changing anything:

- **`ui_state.py` is the single source of truth for the athlete.** The browser
  renders what it is given and derives nothing. If the sprite and the memory
  disagree, the bug is in that one file.
- **`DemoCoach` is interface-compatible with `Coach`.** Same methods, same SSE
  frames. `api/ui.py` never branches on which one it has, so the demo path and
  the real path exercise the same code.

## The endpoints the browser uses

All under `/ui/api`. The coaching turn relays the coach's own frames and appends
its own, so the panel updates because the store changed — not because the
interface guessed.

| | |
| --- | --- |
| `GET /bootstrap` | everything for a cold start in one round trip |
| `GET /athletes/{client_id}` | switch client: their memory, athlete, threads |
| `POST /athletes` | new client, with a memory store of their own |
| `GET /conversations/{id}` | one thread's messages |
| `POST /conversations` | start a thread |
| `POST /conversations/{id}/messages` | run a turn, stream it back |
| `GET /athletes/{id}/memory` | read the store on demand |
| `DELETE /athletes/{id}/memory/{memory_id}` | forget one entry |

Frames on a turn, in order:

```
status          session created, work starting        (from Coach)
tool_use        a tool call; is_memory marks /mnt/memory/ reads and writes
message         a chunk of the reply
done            full answer + the memory paths written
memory.updated  the store re-read, with fresh_ids for what changed
athlete.updated the figure re-derived from it
conversation.updated
turn.end
error           may appear at any point; the turn still finishes cleanly
```

## Checked

Dark and light, 1440×900 and 1280×720, `prefers-reduced-motion` on and off,
keyboard-only through every control. Session history, memory panel and athlete
all survive a reload. A failed turn puts the typed message back in the box
rather than losing it.

Not checked: a real mobile device, and measured contrast ratios — see
`warnings` in `tam-decision.yml`.

## The sprite lab

`/sprite-lab.html` renders the athlete outside the app: every tier, every frame
of the rep, every accessory on its own, and the fully-loaded case. Filter it
with `?group=tiers|phases|traits|loaded`. It is where two real bugs were caught
— plates clipping off the top of the canvas at lockout, and shoulder tape being
drawn under the arm.
