"""
Conversation threads for the Tirma interface.

The coaching API creates a fresh Managed Agents session for every
message on purpose — continuity comes from the memory store, not from a
long-lived conversation. That is the right call for the agent and the
wrong shape for a chat window, which needs a scrollback and a history.

So this module keeps the human-facing half: threads of messages grouped
into named conversations, per client. It holds no coaching state and no
memory. If you delete the file behind it, the coach loses nothing — the
client's training file is still in their memory store, which is the
whole point of the architecture.

Backed by a JSON file, matching `registry.py`. Swapping in a database
means replacing this module and nothing else.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

STORE_PATH = Path(".conversations.json")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def title_from(text: str, limit: int = 46) -> str:
    """A conversation names itself after its first message."""
    clean = " ".join(text.split())
    if len(clean) <= limit:
        return clean or "New conversation"
    return clean[:limit].rstrip(" ,.;:") + "…"


class ConversationStore:
    def __init__(self, path: Path = STORE_PATH) -> None:
        self._path = path
        self._lock = asyncio.Lock()

    # ── persistence ──

    def _read(self) -> dict[str, dict[str, Any]]:
        if not self._path.exists():
            return {}
        try:
            return json.loads(self._path.read_text())
        except json.JSONDecodeError:
            # A corrupt scratch file must never take the demo down.
            return {}

    def _write(self, data: dict[str, dict[str, Any]]) -> None:
        tmp = self._path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, indent=2, default=str))
        tmp.replace(self._path)

    # ── reads ──

    async def for_client(self, client_id: str) -> list[dict[str, Any]]:
        """Summaries for the session rail, newest first."""
        async with self._lock:
            data = self._read()
        rows = [c for c in data.values() if c["client_id"] == client_id]
        rows.sort(key=lambda c: c["started_at"], reverse=True)
        return [self._summary(c) for c in rows]

    async def get(self, conversation_id: str) -> dict[str, Any] | None:
        async with self._lock:
            return self._read().get(conversation_id)

    @staticmethod
    def _summary(c: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": c["id"],
            "client_id": c["client_id"],
            "title": c["title"],
            "started_at": c["started_at"],
            "message_count": len([m for m in c["messages"] if m["role"] in ("user", "agent")]),
            "memory_writes": c.get("memory_writes", 0),
        }

    # ── writes ──

    async def create(self, client_id: str, title: str = "New conversation") -> dict[str, Any]:
        async with self._lock:
            data = self._read()
            conversation = {
                "id": f"con_{uuid.uuid4().hex[:12]}",
                "client_id": client_id,
                "title": title,
                "started_at": _now(),
                "messages": [],
                "memory_writes": 0,
                "named": False,
            }
            data[conversation["id"]] = conversation
            self._write(data)
        return conversation

    async def add_message(
        self, conversation_id: str, role: str, text: str
    ) -> dict[str, Any] | None:
        """Append a message, naming the conversation after the first one."""
        async with self._lock:
            data = self._read()
            conversation = data.get(conversation_id)
            if conversation is None:
                return None
            message = {
                "id": f"msg_{uuid.uuid4().hex[:10]}",
                "role": role,
                "text": text,
                "at": _now(),
            }
            conversation["messages"].append(message)
            if role == "user" and not conversation.get("named"):
                conversation["title"] = title_from(text)
                conversation["named"] = True
            self._write(data)
            return self._summary(conversation)

    async def record_writes(self, conversation_id: str, count: int) -> dict[str, Any] | None:
        if count <= 0:
            return None
        async with self._lock:
            data = self._read()
            conversation = data.get(conversation_id)
            if conversation is None:
                return None
            conversation["memory_writes"] = conversation.get("memory_writes", 0) + count
            self._write(data)
            return self._summary(conversation)

    async def latest_or_new(self, client_id: str) -> dict[str, Any]:
        """The conversation to land in when a client is selected."""
        existing = await self.for_client(client_id)
        if existing:
            full = await self.get(existing[0]["id"])
            if full:
                return full
        return await self.create(client_id)
