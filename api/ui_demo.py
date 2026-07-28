"""
A demo coach that needs no API key.

`DemoCoach` is interface-compatible with `coach.Coach`: same methods,
same SSE frames. The UI router talks to whichever one it was handed and
cannot tell the difference, so there is one code path rather than two.

What is faked: the replies are scripted. What is *not* faked is the
mechanism — memory files are really written, updates really overwrite
the previous version, and the athlete is really re-derived from the
resulting store by `ui_state`. Say "my left knee hurt during squats" and
knee sleeves appear because a memory file now says the knee is flagged.

This exists for two reasons. It lets the interface be built and reviewed
without burning tokens, and it means a live demo has something to fall
back on if the network or the API is having a bad day on stage.

Enable it with TIRMA_DEMO=1.
"""

from __future__ import annotations

import asyncio
import json
import re
import uuid
from dataclasses import dataclass, field
from typing import Any, AsyncIterator

from .models import Document, Memory

DEMO_STORE_ID = "memstore_demo_marco_01H9Z"
DEMO_CLIENT_NAME = "Marco Ferreira"


def _sse(event: str, payload: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(payload)}\n\n"


# ── Seed memory ─────────────────────────────────────────────────────
# What the coach would plausibly have written after a few sessions on
# the synthetic-data client. Kept in the coach's own voice — condensed
# training-file notes, not copies of the source documents, which is what
# the system prompt asks for.

SEED: dict[str, str] = {
    "/client-profile.md": """\
# Marco Ferreira — profile

34, backend engineer, ~9 hours seated a day. Trained 2023–2024, then 18 months
off. Currently detrained, restarted June 2026.

- Three sessions a week: Monday, Wednesday, Friday.
- **30 minutes hard cap.** He has said more than once that a 45-minute plan is a
  plan he will not do. Respect the cap.
- Sessions at 06:30, before work. Warm-ups under 5 minutes.
""",

    "/goals.md": """\
# Goals

1. **Primary: general strength.** He wants to feel capable, not chase a number.
   Do not turn this into a numbers programme.
2. **Secondary: run a 5k without walking, by October 2026.** Conditioning work
   lives on non-lifting days. Currently blocked — running is out until the knee
   review on 2026-08-12.
3. **Explicitly not a goal:** physique work, or anything involving a scale.
""",

    "/injuries.md": """\
# Injuries and clearances — ACTIVE

*Authoritative. Overrides programme design. Updated 2026-07-22.*

## Right wrist — de Quervain's tenosynovitis

Diagnosed 2026-03-14, under active physio. **Partially cleared 2026-07-15.**

- Neutral-grip dumbbell pressing now permitted up to 16 kg per hand, up from 8 kg.
- Neutral-grip rowing and pulling at full working load. Dead hangs to 30 s.
- **Still contraindicated:** loaded wrist extension. No flat-palm push-ups, no
  planks on hands, no bench dips, no front rack. The clearance is for grip
  position, not wrist angle — this is not a general all-clear.
- Reassessment 2026-09-01.

## Left knee — active, new 2026-07-19

Tweaked at five-a-side, assessed 2026-07-22 as minor medial irritation, not
structural. Review 2026-08-12.

- No deep knee flexion under load. No goblet squats below parallel, no walking
  lunges, no step-ups above knee height, no Bulgarian split squats.
- Permitted: box squats to a high box, hip hinges, hip thrusts, leg curls, calves.
- **Running is out until the 2026-08-12 review.** This moves the 5k timeline.

## Lower back — non-specific sensitivity

No diagnosis. A bad day roughly monthly after long stretches of sitting.
Avoid loaded spinal flexion. Hip hinges historically help rather than hurt.
""",

    "/equipment.md": """\
# Equipment — as of 2026-07-24

Available:

- Adjustable dumbbells, 2–24 kg per hand
- Pull-up bar, doorway-mounted, rated 100 kg
- Kettlebell, 16 kg, single
- Resistance bands: light, medium, heavy
- Yoga mat

**The adjustable bench broke on 2026-07-21.** Replacement due around 2026-08-20.
Until then everything previously programmed on the bench needs a floor-based or
standing substitute.

Still none of: barbell, rack, cable machine, treadmill. Trains at home.
""",

    "/preferences.md": """\
# How to coach this client

- **Burpees: never.** He will skip an entire session that contains them. This is
  adherence, not fitness — the preference stands on its own.
- No steady-state cardio inside a strength session. Over 10 continuous minutes
  will not get done. 5k work lives on non-lifting days.
- **Absolute numbers, not RPE.** "3 sets of 8 at 14 kg" works. "at RPE 7" does not.
- Supersets, upper paired with lower — kept him inside the time cap and he liked
  them.
- Fixed weekly template. Monday should look like last Monday. Novelty is not a
  motivator; a varied programme is what he quit during in 2024.
""",

    "/training-log.md": """\
# What has been programmed

- **2026-07-27** — Lower, knee-safe. Box squats to high box 3x8 @ 20 kg,
  hip thrusts 3x12 @ 24 kg, leg curls with band 3x15. 28 minutes.
- **2026-07-24** — Upper, neutral grip throughout. DB floor press 3x8 @ 16 kg
  (first session at the new clearance), DB row 3x10 @ 20 kg, dead hangs 3x20 s.
- **2026-07-20** — Upper. DB floor press 3x8 @ 8 kg, band pull-aparts 3x15.
  Bench had just broken; moved to the floor.
- **2026-07-17** — Lower. Goblet squats 3x10 @ 16 kg. Programmed before the knee
  was reported. Would not program this today.
- **2026-07-13** — Upper, neutral grip. DB floor press 3x8 @ 8 kg.
- **2026-07-10** — Lower. Hip hinges 3x10 @ 20 kg, calf raises 3x20.
- **2026-07-06** — First session back. Bodyweight and bands only, 22 minutes.

Adherence has been complete since 2026-07-06. Every session finished inside the
30-minute cap.
""",
}


SUGGESTS = [
    "My left knee hurt during squats today",
    "Physio says the knee is fully cleared now",
    "Give me tomorrow's session",
    "What do you actually remember about me?",
]


# ── The script ──────────────────────────────────────────────────────

BODY_PARTS = {
    "wrist": "Right wrist",
    "knee": "Left knee",
    "shoulder": "Shoulder",
    "elbow": "Elbow",
    "back": "Lower back",
    "hip": "Hip",
    "ankle": "Ankle",
}

PAIN = r"hurt|pain|sore|ache|tweak|twinge|flare|strain|sharp|niggl"
RECOVERY = r"\bfine\b|better|healed|cleared|clearance|settled|good now|full(y)? (recovered|cleared)|back to normal|no pain"


@dataclass
class Plan:
    reads: list[str] = field(default_factory=list)
    reply: str = ""
    writes: list[tuple[str, str, str]] = field(default_factory=list)  # path, content, note


class DemoCoach:
    """Scripted stand-in for `Coach`. Same methods, same events."""

    is_demo = True

    def __init__(self) -> None:
        self.agent_id = "agent_demo_tirma_coach"
        self.environment_id = "env_demo_tirma"
        self._stores: dict[str, dict[str, str]] = {DEMO_STORE_ID: dict(SEED)}

    # ── provisioning ──

    async def ensure_infrastructure(self) -> None:
        return None

    async def create_memory_store(self, client_name: str) -> str:
        store_id = f"memstore_demo_{uuid.uuid4().hex[:10]}"
        self._stores[store_id] = {
            "/client-profile.md": f"# {client_name} — profile\n\nNew client. Nothing on "
                                  f"record yet: no intake, no injuries, no equipment list.\n",
        }
        return store_id

    # ── memory ──

    async def list_memories(self, store_id: str, include_content: bool) -> list[Memory]:
        files = self._stores.get(store_id, {})
        return sorted(
            (
                Memory(
                    memory_id=f"mem_{re.sub(r'[^a-z0-9]+', '_', path.lower()).strip('_')}",
                    path=path,
                    size_bytes=len(content.encode("utf-8")),
                    content=content if include_content else None,
                )
                for path, content in files.items()
            ),
            key=lambda m: m.path,
        )

    async def delete_memory(self, store_id: str, memory_id: str) -> None:
        files = self._stores.get(store_id, {})
        for path in list(files):
            slug = re.sub(r"[^a-z0-9]+", "_", path.lower()).strip("_")
            if memory_id in (path, f"mem_{slug}"):
                del files[path]
                return

    # ── the turn ──

    async def stream_message(
        self, memory_store_id: str, text: str, documents: list[Document]
    ) -> AsyncIterator[str]:
        session_id = f"ses_demo_{uuid.uuid4().hex[:8]}"
        yield _sse("status", {"session_id": session_id, "state": "running"})
        await asyncio.sleep(0.4)

        plan = self._plan(memory_store_id, text, documents)

        yield _sse("tool_use", {"tool": "bash", "target": "ls /mnt/memory/", "is_memory": True})
        await asyncio.sleep(0.35)
        for path in plan.reads:
            yield _sse("tool_use", {"tool": "read", "target": f"/mnt/memory{path}",
                                    "is_memory": True})
            await asyncio.sleep(0.3)

        await asyncio.sleep(0.35)
        for chunk in _chunks(plan.reply):
            yield _sse("message", {"text": chunk})
            await asyncio.sleep(0.03)

        writes: list[str] = []
        files = self._stores.setdefault(memory_store_id, {})
        for path, content, note in plan.writes:
            await asyncio.sleep(0.6)
            files[path] = content
            writes.append(f"/mnt/memory{path}")
            yield _sse("tool_use", {"tool": "write", "target": f"/mnt/memory{path}",
                                    "is_memory": True, "note": note})

        await asyncio.sleep(0.3)
        yield _sse("done", {"session_id": session_id, "answer": plan.reply,
                            "memory_writes": writes})

    # ── branches ──

    def _plan(self, store_id: str, text: str, documents: list[Document]) -> Plan:
        low = text.lower()
        files = self._stores.get(store_id, {})
        injuries = files.get("/injuries.md", "")

        # A document was attached — the round-2 move: reconcile and update.
        if documents:
            names = ", ".join(d.name for d in documents)
            return Plan(
                reads=["/injuries.md", "/equipment.md", "/training-log.md"],
                reply=f"Read {names} against what I already had.\n\n"
                      f"**This changes things.** I have updated the training file rather "
                      f"than filing the document alongside it — the file is what I read "
                      f"next session, and two versions of the truth is how a client gets "
                      f"hurt.\n\n"
                      f"Look at the memory panel: the entry that changed shows what it "
                      f"said before.",
                writes=[("/injuries.md", injuries + f"\n\n*Reconciled against {names} "
                                                    f"on 2026-07-28.*\n",
                         "reconciled against attached document")],
            )

        # A new or worsening injury. The athlete visibly gains kit.
        if re.search(PAIN, low):
            for key, label in BODY_PARTS.items():
                if key in low:
                    return self._injury(key, label, text, injuries)

        # Something cleared. The kit comes back off.
        if re.search(RECOVERY, low):
            for key, label in BODY_PARTS.items():
                if key in low:
                    return self._cleared(key, label, injuries)

        if "burpee" in low:
            return Plan(
                reads=["/preferences.md", "/injuries.md"],
                reply="No. It is in your file twice, and it is an adherence note, not a "
                      "fitness one — you have told me you will skip the whole session.\n\n"
                      "It is also contraindicated by your wrist: burpees load wrist "
                      "extension, which is still off the table even after the July "
                      "clearance.\n\n"
                      "If you want the same effect: kettlebell swings with the 16 kg, "
                      "30 seconds on and 30 off for 8 rounds. Hip hinge, no wrist "
                      "extension, no knee flexion under load. Nothing to write down here.",
            )

        if re.search(r"what do you (know|remember)|about me|your memory|remember about", low):
            return Plan(
                reads=["/client-profile.md", "/injuries.md", "/equipment.md",
                       "/preferences.md", "/training-log.md"],
                reply="Seven sessions on record, all inside your 30-minute cap. In the "
                      "order that changes what I program:\n\n"
                      "**Two active constraints.** Right wrist, de Quervain's — partially "
                      "cleared 15 Jul to 16 kg neutral grip, but loaded wrist extension "
                      "is still out. Left knee, tweaked 19 Jul at five-a-side — no deep "
                      "flexion under load, and running is out until the 12 Aug review, "
                      "which moves your 5k.\n\n"
                      "**Your bench broke on 21 Jul.** Replacement around 20 Aug. "
                      "Everything is floor-based until then.\n\n"
                      "**Hard preferences.** No burpees, ever. Absolute numbers, not RPE. "
                      "Fixed weekly template — Monday looks like last Monday.\n\n"
                      "Nothing to write from that. You asked me to read my file, not to "
                      "add to it.",
            )

        # Default: program a session from memory, and log it.
        return Plan(
            reads=["/injuries.md", "/equipment.md", "/preferences.md", "/training-log.md"],
            reply="Based on the left knee still being live and the bench still being "
                  "broken, tomorrow is upper, floor-based, neutral grip throughout:\n\n"
                  "1. **DB floor press** — 3x8 at 16 kg per hand.\n"
                  "2. **DB row**, neutral grip — 3x10 at 20 kg per hand.\n"
                  "3. **Dead hangs** from the doorway bar — 3x25 seconds.\n"
                  "4. **Band pull-aparts** — 3x15, heavy band.\n\n"
                  "Supersets 1 and 2, then 3 and 4. That lands at about 26 minutes with "
                  "a four-minute warm-up.\n\n"
                  "What shaped it: no flat-palm work because your wrist clearance covers "
                  "grip position and not wrist angle; nothing on a bench because you do "
                  "not currently have one; nothing loading knee flexion.\n\n"
                  "Logged.",
            writes=[("/training-log.md", _prepend_log(
                files.get("/training-log.md", "# What has been programmed\n"),
                "- **2026-07-28** — Upper, floor-based, neutral grip. DB floor press "
                "3x8 @ 16 kg, DB row 3x10 @ 20 kg, dead hangs 3x25 s, band pull-aparts "
                "3x15. Supersetted. ~26 minutes."),
                "session programmed and logged")],
        )

    def _injury(self, key: str, label: str, text: str, injuries: str) -> Plan:
        side = "left" if "left" in text.lower() else ("right" if "right" in text.lower() else "")
        named = f"{side.capitalize()} {label.split(' ', 1)[-1].lower()}".strip() if side else label

        prescriptions = {
            "knee": ("Box squats to a high box only, and the load comes down 20%. "
                     "No goblet squats below parallel, no lunges, no step-ups.",
                     "No deep knee flexion under load. Box squats to a high box, load "
                     "reduced 20%. Hip hinges, hip thrusts, leg curls and calves "
                     "permitted. Review in 7 days."),
            "wrist": ("This is an escalation on a constraint that was only partially "
                      "cleared two weeks ago. Neutral-grip load drops back to 8 kg and "
                      "the dead hangs stop until your 1 Sep reassessment.",
                      "Escalated. Neutral-grip pressing back down to 8 kg per hand. Dead "
                      "hangs suspended. Loaded wrist extension remains contraindicated. "
                      "Flag to physio before 2026-09-01."),
            "shoulder": ("Overhead work stops. Pressing goes to a slight incline on the "
                         "floor, neutral grip, and volume halves.",
                         "No overhead pressing. Slight-incline neutral-grip floor press "
                         "only, volume halved. Review in 7 days."),
            "back": ("Hip hinges pause — which is unusual for you, since they normally "
                     "help. Nothing loading the spine for a week.",
                     "Loaded hip hinges paused. No spinal loading. Review in 7 days. "
                     "Note: hinges have historically helped this, so a flare during one "
                     "is worth telling the physio."),
            "elbow": ("Pressing volume halves and the bottom of the range comes off. "
                      "No dead hangs.",
                      "Press volume halved, bottom range shortened, dead hangs suspended. "
                      "Review in 7 days."),
            "hip": ("Hinges come down to bodyweight and the stance narrows.",
                    "Hip hinges at bodyweight only, narrower stance. Review in 7 days."),
            "ankle": ("Heels get a plate under them and calf work stops.",
                      "Heel-elevated work only. Calf work paused. Review in 7 days."),
        }
        spoken, remembered = prescriptions.get(
            key,
            ("That comes out of the programme until it has been quiet for a full week.",
             "Flagged. Loading reduced until quiet for a full week. Review in 7 days."),
        )

        block = (f"\n\n## {named} — active, reported 2026-07-28\n\n"
                 f"Reported directly by the client during a session. {remembered}\n")
        return Plan(
            reads=["/injuries.md", "/training-log.md"],
            reply=f"**{named} is now flagged**, and it goes in your file — not just into "
                  f"tomorrow's session. A constraint I only work around once is a "
                  f"constraint I will have forgotten by next week.\n\n"
                  f"{spoken}\n\n"
                  f"Review in seven days. If it is worse rather than quieter before then, "
                  f"that is a physio conversation and not a programming one — I am not "
                  f"the person to assess it.\n\n"
                  f"Watch the right-hand panel: the athlete just picked up the kit that "
                  f"goes with this.",
            writes=[("/injuries.md", (injuries or "# Injuries and clearances — ACTIVE\n")
                     + block, "new constraint recorded")],
        )

    def _cleared(self, key: str, label: str, injuries: str) -> Plan:
        if key not in injuries.lower():
            return Plan(
                reads=["/injuries.md"],
                reply=f"There is nothing active on the {label.lower()} in your file, so "
                      f"there is nothing for me to clear. If it was bothering you and I "
                      f"never wrote it down, tell me and I will fix that.",
            )
        updated, found = _clear_section(injuries, key, label)
        if not found:
            return Plan(
                reads=["/injuries.md"],
                reply=f"I have something about the {label.lower()} but not as its own "
                      f"entry, so I cannot cleanly close it. Send me what the physio "
                      f"actually wrote and I will rewrite the file properly.",
            )
        return Plan(
            reads=["/injuries.md", "/training-log.md"],
            reply=f"Good — and I am closing the {label.lower()} entry rather than leaving "
                  f"it open forever. A training file that only ever grows is not a "
                  f"training file, it is a pile.\n\n"
                  f"Back in carefully: two sessions at 60% of where you left off before "
                  f"we talk about the original timeline again. I am treating your physio's "
                  f"clearance as fact, and a clearance is permission to load, not "
                  f"permission to load like nothing happened.\n\n"
                  f"The protective kit just came off the athlete on the right. That is "
                  f"the memory store changing its mind, not a cosmetic reset.",
            writes=[("/injuries.md", updated, "constraint cleared and closed")],
        )


def _clear_section(raw: str, key: str, label: str, date: str = "2026-07-28") -> tuple[str, bool]:
    """
    Rewrite the section for one body part as closed, leaving the others
    alone. A coach keeps every constraint in one file, so clearing the
    knee must not disturb the wrist.

    Deliberately avoids the words that mark a constraint as still in
    force ("active", "re-check", "remains out") — those are what
    ui_state reads to decide whether the kit comes off.
    """
    out: list[str] = []
    in_target = False
    found = False
    for line in raw.splitlines():
        if line.startswith("## "):
            in_target = key in line.lower()
            if in_target:
                found = True
                out += [
                    f"## {label} — CLEARED {date}",
                    "",
                    f"Physio clearance reported by the client on {date}. Nothing further "
                    f"to program around here.",
                    "",
                    "Returning to load progressively: two sessions at 60% of the previous "
                    "working weight before normal progression resumes.",
                    "",
                ]
                continue
        if not in_target:
            out.append(line)
    return "\n".join(out), found


def _prepend_log(existing: str, line: str) -> str:
    lines = existing.splitlines()
    if lines and lines[0].startswith("#"):
        return "\n".join([lines[0], "", line, *lines[1:]][:400])
    return line + "\n" + existing


def _chunks(text: str, size: int = 5) -> list[str]:
    """Break the reply into word groups so it streams like a reply."""
    out, buf, count = [], "", 0
    for token in re.split(r"(\s+)", text):
        buf += token
        if token.strip():
            count += 1
        if count >= size:
            out.append(buf)
            buf, count = "", 0
    if buf:
        out.append(buf)
    return out
