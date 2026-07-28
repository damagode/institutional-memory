"""
Tirma UI · memory → athlete.

One job: turn what is actually in a client's memory store into the
athlete the interface draws. The browser never decides this. If the
pixel athlete is wearing wrist wraps, it is because a memory entry says
the wrist is hurt.

The input is whatever `Coach.list_memories` returns — raw markdown files
with a path and a body. Everything the UI shows (kind, title, summary,
accessories, tier) is derived here, so the interface can't drift from
what the agent chose to remember.

Nothing in this module talks to the network, so it is straightforward to
test: pass dicts in, assert on dicts out.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Iterable


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ── Tiers ───────────────────────────────────────────────────────────
# Driven by sessions the coach has actually logged in memory, not by
# messages sent. Talking about training does not make anyone stronger.
# Fitness is one of the few domains where levels are honest rather than
# imposed — the progression is the point of the product.

TIERS: list[dict[str, Any]] = [
    {"label": "Twig", "at": 0, "blurb": "Day one. Bar only."},
    {"label": "Sprout", "at": 2, "blurb": "Something is happening."},
    {"label": "Solid", "at": 5, "blurb": "Shirts fit differently now."},
    {"label": "Buff", "at": 10, "blurb": "Doorframes are a consideration."},
    {"label": "Beast", "at": 18, "blurb": "The bar bends a little."},
    {"label": "Absolute Unit", "at": 30, "blurb": "Gravity files a complaint."},
]


# ── Entry kinds ─────────────────────────────────────────────────────
# The kind drives the semantic colour on the left edge of a memory card.
# It is status and risk — an active injury is a different order of thing
# from a stated preference — not an editorial category.

KIND_SEVERITY = {
    "injury": "critical",
    "constraint": "warning",
    "goal": "info",
    "progress": "success",
    "program": "info",
    "preference": "muted",
    "profile": "muted",
}

_KIND_PATTERNS: list[tuple[str, str]] = [
    ("injury", r"injur|pain|tendon|sprain|strain|flare|physio|niggle|clearance|cleared for"),
    ("progress", r"personal record|\bpr\b|1rm|best lift|logged session|training log|progress"),
    ("program", r"program|programme|split|routine|block|mesocycle|workout plan"),
    ("goal", r"\bgoal|target|aiming for|objective|wants to"),
    ("constraint", r"equipment|kit|schedule|availabilit|constraint|no access|only has|travel"),
    ("preference", r"prefer|dislike|hates|refuses|will not|likes"),
]

_STEM_KINDS = {
    "injuries": "injury", "injury": "injury",
    "limitation": "injury", "limitations": "injury",
    "records": "progress", "record": "progress", "log": "progress", "progress": "progress",
    "programme": "program", "program": "program",
    "goals": "goal", "goal": "goal",
    "constraints": "constraint", "constraint": "constraint", "equipment": "constraint",
    "preferences": "preference", "preference": "preference",
    "profile": "profile", "intake": "profile",
}


def infer_kind(path: str, content: str = "") -> str:
    """Best guess at an entry's kind. The filename wins, then the text."""
    stem = path.rsplit("/", 1)[-1].lower()
    for key, kind in _STEM_KINDS.items():
        if key in stem:
            return kind
    low = content.lower()
    for kind, pattern in _KIND_PATTERNS:
        if re.search(pattern, low):
            return kind
    return "profile"


# ── Parsing a raw memory file ───────────────────────────────────────


def _title_and_body(content: str, path: str) -> tuple[str, str]:
    """The first markdown heading is the title; the rest is the summary."""
    lines = [ln.rstrip() for ln in (content or "").splitlines()]
    title, start = "", 0
    for i, line in enumerate(lines):
        if not line.strip():
            continue
        heading = re.match(r"^#{1,6}\s+(.*)$", line)
        title = (heading.group(1) if heading else re.sub(r"^[-*]\s+", "", line)).strip(" *_#")
        start = i + 1
        break
    if not title:
        title = path.rsplit("/", 1)[-1].removesuffix(".md").replace("-", " ").capitalize()

    body_lines = []
    for line in lines[start:]:
        if re.match(r"^#{1,6}\s+", line):
            # Fold sub-headings into the flow rather than dropping them.
            body_lines.append(re.sub(r"^#{1,6}\s+", "", line).strip() + ":")
        else:
            body_lines.append(re.sub(r"^[-*]\s+", "· ", line))
    body = re.sub(r"\n{3,}", "\n\n", "\n".join(body_lines).strip())
    return title[:120], body


def parse_memory(raw: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Normalise `Coach.list_memories` output into what the panel renders.

    Accepts the `Memory` model dumped to dicts:
    `{memory_id, path, size_bytes, content}`.
    """
    entries: list[dict[str, Any]] = []
    for item in raw:
        path = item.get("path") or ""
        content = item.get("content") or ""
        title, body = _title_and_body(content, path)
        entries.append({
            "id": item.get("memory_id") or item.get("id") or path,
            "path": path,
            "kind": infer_kind(path, content),
            "title": title,
            "body": body,
            "raw": content,
            "size_bytes": item.get("size_bytes") or len(content.encode("utf-8")),
            "updated_at": None,
            "previous": None,
            "superseded_by": None,
            "live_text": content,
            "cleared": [],
        })
    for entry in entries:
        resolve_sections(entry)
    order = {k: i for i, k in enumerate(
        ["injury", "constraint", "progress", "goal", "program", "preference", "profile"])}
    entries.sort(key=lambda e: (order.get(e["kind"], 99), e["path"]))
    return entries


# ── Is a constraint still in force? ─────────────────────────────────
# The system prompt tells the coach a constraint stays live until
# something explicitly clears it, and to read partial clearances
# precisely: "cleared for X" is not "cleared for everything near X".
#
# A coach writes one injuries file with several constraints in it, so
# this has to work per section, not per file. Clearing the knee must
# take the knee sleeves off the athlete without touching the wrist
# wraps — and a *partial* clearance must take nothing off at all.

_CLEARED = r"cleared|resolved|no longer|healed|discharged|fully recovered|back to full"

# Anything here keeps a section in force, and beats the clearance words
# above. "Partially cleared … still contraindicated" stays live.
_STILL_LIVE = (
    r"\bactive\b|\bongoing\b|re-?check|reassess|review \d|still contraindicated"
    r"|remains? (out|off|contraindicated)|partial|do not read this"
)

_HEADING = re.compile(r"^#{2,6}\s+(.*)$", re.M)


def split_sections(raw: str) -> list[tuple[str | None, str]]:
    """Break a memory file into (heading, text). The preamble comes first."""
    raw = raw or ""
    marks = list(_HEADING.finditer(raw))
    if not marks:
        return [(None, raw)]
    out: list[tuple[str | None, str]] = []
    if marks[0].start() > 0:
        out.append((None, raw[: marks[0].start()]))
    for i, mark in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(raw)
        out.append((mark.group(1).strip(), raw[mark.start(): end]))
    return out


def section_cleared(text: str) -> bool:
    low = text.lower()
    if re.search(_STILL_LIVE, low):
        return False
    return bool(re.search(_CLEARED, low))


def resolve_sections(entry: dict[str, Any]) -> None:
    """
    Split an entry into constraints and work out which are still live.

    Sets `live_text` (what the trait rules read) and `cleared` (the
    headings that have been closed, so the panel can show them).
    """
    sections = split_sections(entry.get("raw", ""))
    live, cleared = [], []
    for heading, text in sections:
        if heading and section_cleared(text):
            cleared.append(heading)
        else:
            live.append(text)
    entry["live_text"] = "\n".join(live)
    entry["cleared"] = cleared
    # Every constraint in the file is closed → the entry itself is closed.
    if entry.get("kind") == "injury" and cleared and not any(
        h for h, t in sections if h and not section_cleared(t)
    ):
        entry["superseded_by"] = "cleared"


# ── Traits ──────────────────────────────────────────────────────────
# Each rule reads memory and puts something on the athlete.
# `require_kind` keeps a rule honest: a passing mention of "knee" in a
# goal must not produce knee sleeves — only an injury entry does.


@dataclass(frozen=True)
class TraitRule:
    trait: str
    label: str
    pattern: str
    severity: str = "muted"
    require_kind: tuple[str, ...] = ()
    note: str = ""

    def matches(self, entry: dict[str, Any]) -> bool:
        if self.require_kind and entry.get("kind") not in self.require_kind:
            return False
        # `live_text` excludes constraints that have been cleared, so a
        # healed knee stops producing knee sleeves.
        text = entry.get("live_text", entry.get("raw", ""))
        return bool(re.search(self.pattern, text.lower()))


TRAIT_RULES: tuple[TraitRule, ...] = (
    # On the body — injuries and load.
    TraitRule("wrist_brace", "Wrist brace", r"wrist.{0,60}(brace|immobilis|immobiliz|splint)",
              "critical", ("injury",), "Braced, not just wrapped"),
    TraitRule("wrist_wrap", "Wrist wraps", r"wrist", "critical", ("injury",),
              "Wraps on because the wrist is flagged"),
    TraitRule("knee_sleeve", "Knee sleeves", r"knee", "critical", ("injury",),
              "Sleeves on because the knee is flagged"),
    TraitRule("elbow_sleeve", "Elbow sleeves", r"elbow", "critical", ("injury",),
              "Sleeves on because the elbow is flagged"),
    TraitRule("shoulder_tape", "Shoulder tape", r"shoulder|rotator|impinge", "critical", ("injury",),
              "Taped because the shoulder is flagged"),
    TraitRule("belt", "Lifting belt", r"deadlift|lower back|heavy squat|\bbelt",
              "warning", ("program", "injury", "progress"), "Belt for the heavy pulls"),
    TraitRule("headband", "Headband", r"\b5k\b|\brun|cardio|conditioning|zone 2|rowing",
              "info", ("goal", "program"), "There is conditioning in the plan"),
    TraitRule("cap", "Cap", r"outdoor|outside|\bpark\b|beach|\bsun\b", "info",
              ("constraint", "program", "preference"), "Some of it happens outdoors"),
    TraitRule("shades", "Shades", r"personal record|\bpr\b|1rm|personal best", "success",
              ("progress",), "Earned by a personal record"),

    # On the floor — the small human details.
    TraitRule("chalk", "Chalk", r"chalk|grip slip|grip fail|grip strength", "muted", (),
              "Grip came up in memory"),
    TraitRule("water_bottle", "Water bottle", r"hydrat|water intake|drinks water", "muted", (),
              "Hydration is tracked"),
    TraitRule("coffee", "Coffee", r"coffee|espresso|caffeine|before work|0[4-7]:\d\d|early morning",
              "muted", (), "Trains early, with coffee"),
    TraitRule("notebook", "Training log", r"\blog\b|journal|notebook|writes it down|spreadsheet",
              "muted", (), "Keeps a written log"),
    TraitRule("towel", "Towel", r"towel|sweat", "muted", (), "Mentioned in memory"),
    TraitRule("banana", "Banana", r"banana|snack|pre-?workout meal|fuel|breakfast", "muted", (),
              "Pre-session fuel is in memory"),
    TraitRule("cat", "The cat", r"home gym|garage|spare room|apartment|trains at home", "muted", (),
              "Trains at home, and is not alone"),
)


# ── How many sessions are on record ─────────────────────────────────

_DATE_PATTERNS = (
    r"\b\d{4}-\d{2}-\d{2}\b",
    r"\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b",
)


def count_sessions(entries: Iterable[dict[str, Any]]) -> int:
    """
    Count the sessions the coach has written down.

    Every distinct date in a log, record or programme note counts once.
    An explicit "session 12" wins if it is higher — some coaches number
    them, and their number beats our inference.
    """
    dates: set[str] = set()
    explicit = 0
    for entry in entries:
        if entry.get("kind") not in ("progress", "program"):
            continue
        low = entry.get("raw", "").lower()
        for pattern in _DATE_PATTERNS:
            dates.update(m.group(0) for m in re.finditer(pattern, low))
        for m in re.finditer(r"session\s*#?\s*(\d{1,3})", low):
            explicit = max(explicit, int(m.group(1)))
    return max(len(dates), explicit)


def tier_for(sessions_logged: int) -> tuple[int, float]:
    """Return (tier index, progress toward the next tier as 0..1)."""
    index = 0
    for i, tier in enumerate(TIERS):
        if sessions_logged >= tier["at"]:
            index = i
    if index >= len(TIERS) - 1:
        return index, 1.0
    here, nxt = TIERS[index]["at"], TIERS[index + 1]["at"]
    span = max(1, nxt - here)
    return index, min(1.0, max(0.0, (sessions_logged - here) / span))


def derive_athlete(
    entries: Iterable[dict[str, Any]],
    *,
    name: str = "Athlete",
    sessions_logged: int | None = None,
) -> dict[str, Any]:
    """
    Build the athlete the UI draws, from the memory store alone.

    Entries marked cleared are skipped — a resolved injury takes the
    wraps back off, which is the point of a memory that updates instead
    of only appending.
    """
    entries = list(entries)
    live = [e for e in entries if not e.get("superseded_by")]
    if sessions_logged is None:
        sessions_logged = count_sessions(live)

    traits: list[dict[str, Any]] = []
    seen: set[str] = set()
    for rule in TRAIT_RULES:
        if rule.trait in seen:
            continue
        for entry in live:
            if not rule.matches(entry):
                continue
            # A brace supersedes plain wraps — don't draw both.
            if rule.trait == "wrist_wrap" and "wrist_brace" in seen:
                break
            traits.append({
                "id": rule.trait,
                "label": rule.label,
                "severity": rule.severity,
                "source_id": entry.get("id"),
                "source_path": entry.get("path"),
                "note": rule.note or f"From {entry.get('path')}",
            })
            seen.add(rule.trait)
            break

    tier, progress = tier_for(sessions_logged)
    has_injury = any(e.get("kind") == "injury" for e in live)
    has_record = any(e.get("kind") == "progress" for e in live)

    return {
        "name": name,
        "tier": tier,
        "tier_label": TIERS[tier]["label"],
        "blurb": TIERS[tier]["blurb"],
        "progress": round(progress, 3),
        "sessions_logged": sessions_logged,
        "plates": min(3, 1 + tier // 2),
        "mood": "neutral" if has_injury else ("grin" if has_record else "neutral"),
        "traits": traits,
    }


# ── Watching a store change ─────────────────────────────────────────
# The memory API carries no per-entry timestamp, and the demo needs to
# show a memory being *changed*, not merely present. So we fingerprint
# every entry the UI has shown: what changed, when, and what it said
# before. That is what fills "updated 20 s ago" and the "what this said
# before" disclosure — real diffs, not decoration.


class MemoryWatcher:
    """Per-store fingerprints of everything the UI has shown so far."""

    def __init__(self) -> None:
        self._seen: dict[str, dict[str, dict[str, Any]]] = {}

    def apply(self, store_id: str, entries: list[dict[str, Any]]) -> list[str]:
        """
        Stamp `entries` in place with `updated_at` / `previous` and return
        the ids that are new or changed since the last call. The first
        call for a store establishes the baseline and reports nothing as
        fresh — everything there predates the page being open.
        """
        first_pass = store_id not in self._seen
        seen = self._seen.setdefault(store_id, {})
        stamp = now_iso()
        fresh: list[str] = []

        for entry in entries:
            digest = hashlib.sha256(entry.get("raw", "").encode("utf-8")).hexdigest()
            record = seen.get(entry["path"])
            if record is None:
                seen[entry["path"]] = {
                    "digest": digest, "at": stamp, "body": entry["body"], "previous": None,
                }
                if not first_pass:
                    fresh.append(entry["id"])
            elif record["digest"] != digest:
                record.update(
                    digest=digest, at=stamp, previous=record["body"], body=entry["body"],
                )
                fresh.append(entry["id"])
            entry["updated_at"] = seen[entry["path"]]["at"]
            entry["previous"] = seen[entry["path"]]["previous"]

        # Anything that vanished was deleted — the "forget that" half.
        live_paths = {e["path"] for e in entries}
        for path in list(seen):
            if path not in live_paths:
                del seen[path]

        return fresh
