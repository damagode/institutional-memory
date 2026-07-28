"""
The endpoints the Tirma interface calls.

This router sits on top of the coaching API rather than beside it. It
adds exactly two things the browser needs and the agent does not:

  · conversations — a scrollback, because the coach runs a fresh session
    per message and so has no thread of its own;
  · the athlete — the pixel figure, derived from the memory store by
    `ui_state` so the drawing can never disagree with what is remembered.

Everything else is passed straight through to `Coach` (or `DemoCoach`,
which is interface-compatible). The coaching turn itself is not
reimplemented here — this router relays the coach's own SSE frames and
appends its own once the turn is done.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, AsyncIterator

from fastapi import APIRouter, Body, HTTPException
from fastapi.responses import FileResponse, StreamingResponse

from .conversations import ConversationStore
from .models import Client, CreateClientRequest, Document
from .registry import ClientRegistry
from .ui_demo import DEMO_CLIENT_NAME, DEMO_STORE_ID, SUGGESTS, DemoCoach
from .ui_state import MemoryWatcher, derive_athlete, now_iso, parse_memory

UI_DIR = Path(__file__).resolve().parent.parent / "ui"

router = APIRouter(prefix="/ui/api", tags=["interface"])

conversations = ConversationStore()
watcher = MemoryWatcher()

# Set by `install()` at import time in main.py.
_coach: Any = None
_registry: ClientRegistry | None = None


def demo_mode() -> bool:
    return os.environ.get("TIRMA_DEMO", "").lower() in ("1", "true", "yes", "on")


def install(coach: Any, registry: ClientRegistry) -> None:
    """Hand the router the coach and registry the app is already using."""
    global _coach, _registry
    _coach, _registry = coach, registry


def _sse(event: str, payload: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(payload)}\n\n"


async def _ensure_demo_client() -> Client:
    """
    In demo mode there is one client on the shelf, pointed at the seeded
    store, so the interface has something to show on first load.
    """
    assert _registry is not None
    for client in await _registry.list():
        if client.memory_store_id == DEMO_STORE_ID:
            return client
    return await _registry.add(DEMO_CLIENT_NAME, DEMO_STORE_ID)


async def _clients() -> list[Client]:
    assert _registry is not None
    clients = await _registry.list()
    if not clients and demo_mode():
        return [await _ensure_demo_client()]
    return clients


async def _require_client(client_id: str) -> Client:
    assert _registry is not None
    client = await _registry.get(client_id)
    if client is None:
        raise HTTPException(404, f"No client with id {client_id!r}")
    return client


async def _memory_and_athlete(client: Client) -> tuple[dict, dict, list[str]]:
    """
    Read the client's memory store and derive everything the right-hand
    panel shows. One read, both payloads, so the panel and the athlete
    are always the same snapshot.
    """
    raw = await _coach.list_memories(client.memory_store_id, True)
    entries = parse_memory([m.model_dump() for m in raw])
    fresh = watcher.apply(client.memory_store_id, entries)
    memory = {
        "store_id": client.memory_store_id,
        "updated_at": max((e["updated_at"] for e in entries if e["updated_at"]),
                          default=now_iso()),
        "entries": entries,
    }
    athlete = derive_athlete(entries, name=client.name)
    return memory, athlete, fresh


# ── the page ────────────────────────────────────────────────────────


@router.get("/bootstrap")
async def bootstrap(client_id: str | None = None) -> dict[str, Any]:
    """Everything the interface needs for a cold start, in one round trip."""
    clients = await _clients()
    if not clients:
        return {
            "demo": demo_mode(),
            "agent": {"id": _coach.agent_id, "environment_id": _coach.environment_id},
            "athletes": [],
            "active": None,
        }

    active = next((c for c in clients if c.client_id == client_id), clients[0])
    memory, athlete, _ = await _memory_and_athlete(active)
    conversation = await conversations.latest_or_new(active.client_id)

    return {
        "demo": demo_mode(),
        "agent": {"id": _coach.agent_id, "environment_id": _coach.environment_id},
        "athletes": [
            {"id": c.client_id, "name": c.name, "store_id": c.memory_store_id}
            for c in clients
        ],
        "active": {
            "id": active.client_id,
            "name": active.name,
            "store_id": active.memory_store_id,
        },
        "memory": memory,
        "athlete": athlete,
        "conversations": await conversations.for_client(active.client_id),
        "active_conversation_id": conversation["id"],
        "messages": conversation["messages"],
        "suggests": SUGGESTS if demo_mode() else [
            "Give me tomorrow's session",
            "My left knee hurt during squats today",
            "What do you actually remember about me?",
        ],
    }


@router.get("/athletes/{client_id}")
async def read_athlete(client_id: str) -> dict[str, Any]:
    """Switch to another client: their memory, their athlete, their threads."""
    client = await _require_client(client_id)
    memory, athlete, _ = await _memory_and_athlete(client)
    conversation = await conversations.latest_or_new(client_id)
    return {
        "active": {"id": client.client_id, "name": client.name,
                   "store_id": client.memory_store_id},
        "memory": memory,
        "athlete": athlete,
        "conversations": await conversations.for_client(client_id),
        "active_conversation_id": conversation["id"],
        "messages": conversation["messages"],
    }


@router.post("/athletes", status_code=201)
async def create_athlete(body: CreateClientRequest) -> dict[str, Any]:
    """A new client, with a memory store of their own."""
    assert _registry is not None
    store_id = await _coach.create_memory_store(body.name)
    client = await _registry.add(body.name, store_id)
    memory, athlete, _ = await _memory_and_athlete(client)
    conversation = await conversations.create(client.client_id)
    return {
        "active": {"id": client.client_id, "name": client.name, "store_id": store_id},
        "memory": memory,
        "athlete": athlete,
        "conversations": await conversations.for_client(client.client_id),
        "active_conversation_id": conversation["id"],
        "messages": [],
    }


# ── conversations ───────────────────────────────────────────────────


@router.get("/conversations/{conversation_id}")
async def read_conversation(conversation_id: str) -> dict[str, Any]:
    conversation = await conversations.get(conversation_id)
    if conversation is None:
        raise HTTPException(404, f"No conversation with id {conversation_id!r}")
    return {"id": conversation["id"], "title": conversation["title"],
            "started_at": conversation["started_at"],
            "messages": conversation["messages"]}


@router.post("/conversations", status_code=201)
async def create_conversation(client_id: str = Body(..., embed=True)) -> dict[str, Any]:
    await _require_client(client_id)
    conversation = await conversations.create(client_id)
    return {
        "conversation": {
            "id": conversation["id"], "client_id": client_id,
            "title": conversation["title"], "started_at": conversation["started_at"],
            "message_count": 0, "memory_writes": 0,
        },
    }


@router.post("/conversations/{conversation_id}/messages")
async def send(
    conversation_id: str,
    text: str = Body(..., embed=True),
    documents: list[Document] = Body(default_factory=list),
) -> StreamingResponse:
    """
    Run one coaching turn and stream it.

    The coach's own frames (`status`, `tool_use`, `message`, `error`,
    `done`) are relayed untouched. Once the turn ends we re-read the
    memory store and append two more: `memory.updated` and
    `athlete.updated`. That is the near-real-time link — the panel and
    the pixel athlete change because the store changed, not because the
    interface guessed.
    """
    conversation = await conversations.get(conversation_id)
    if conversation is None:
        raise HTTPException(404, f"No conversation with id {conversation_id!r}")
    client = await _require_client(conversation["client_id"])

    await conversations.add_message(conversation_id, "user", text)

    async def relay() -> AsyncIterator[str]:
        answer = ""
        writes: list[str] = []
        failed = False

        try:
            async for frame in _coach.stream_message(
                client.memory_store_id, text, documents
            ):
                yield frame
                # Peek at the frames we need to act on afterwards, without
                # taking over the coach's contract.
                if frame.startswith("event: done"):
                    payload = _payload(frame)
                    answer = payload.get("answer", "")
                    writes = payload.get("memory_writes", [])
                elif frame.startswith("event: error"):
                    failed = True
        except Exception as exc:
            yield _sse("error", {"detail": f"{type(exc).__name__}: {exc}"})
            failed = True

        if answer:
            await conversations.add_message(conversation_id, "agent", answer)
        summary = await conversations.record_writes(conversation_id, len(writes))

        # Re-read the store even on failure — a turn can write memory and
        # then fall over, and the panel should show what landed.
        try:
            memory, athlete, fresh = await _memory_and_athlete(client)
            yield _sse("memory.updated", {"memory": memory, "fresh_ids": fresh})
            yield _sse("athlete.updated", {"athlete": athlete})
        except Exception as exc:
            yield _sse("error", {"detail": f"Could not re-read memory: {exc}"})

        if summary is None:
            full = await conversations.get(conversation_id)
            summary = ConversationStore._summary(full) if full else None
        if summary:
            yield _sse("conversation.updated", {"conversation": summary})

        yield _sse("turn.end", {"ok": not failed})

    return StreamingResponse(
        relay(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


def _payload(frame: str) -> dict[str, Any]:
    for line in frame.splitlines():
        if line.startswith("data:"):
            try:
                return json.loads(line[5:].strip())
            except json.JSONDecodeError:
                return {}
    return {}


# ── memory ──────────────────────────────────────────────────────────


@router.get("/athletes/{client_id}/memory")
async def read_memory(client_id: str) -> dict[str, Any]:
    """Poll the store directly. Used on demand, not on a timer."""
    client = await _require_client(client_id)
    memory, athlete, fresh = await _memory_and_athlete(client)
    return {"memory": memory, "athlete": athlete, "fresh_ids": fresh}


@router.delete("/athletes/{client_id}/memory/{memory_id}", status_code=200)
async def forget(client_id: str, memory_id: str) -> dict[str, Any]:
    """The 'forget that' half of memory management."""
    client = await _require_client(client_id)
    await _coach.delete_memory(client.memory_store_id, memory_id)
    memory, athlete, _ = await _memory_and_athlete(client)
    return {"memory": memory, "athlete": athlete}


# ── the page itself ─────────────────────────────────────────────────


def index() -> FileResponse:
    return FileResponse(UI_DIR / "index.html")
