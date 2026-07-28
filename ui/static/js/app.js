/* ─────────────────────────────────────────────────────────────────
   Tirma · app
   Renders the three panes and keeps them in step with the coaching API.

   The server is the only source of truth. Nothing here invents state:
   the athlete's build and accessories arrive already derived from the
   client's memory store (api/ui_state.py), so the pixel figure and the
   agent can never disagree about what is remembered.

   A coaching turn is one POST that streams Server-Sent Events back:
   the coach's own status / tool_use / message / done frames, then the
   two this interface adds once the store has been re-read —
   memory.updated and athlete.updated.
   ───────────────────────────────────────────────────────────────── */

import { icon } from "./icons.js";
import { AvatarStage, TIERS, TRAIT_LABELS } from "./avatar.js";

const $ = (id) => document.getElementById(id);

const el = {
  metaAgent: $("metaAgent"),
  metaStore: $("metaStore"),
  live: $("liveState"),
  themeToggle: $("themeToggle"),
  replayIntro: $("replayIntro"),
  picker: $("athletePicker"),
  newAthlete: $("newAthlete"),
  newSession: $("newSession"),
  sessionList: $("sessionList"),
  railEmpty: $("railEmpty"),
  railNote: $("railNote"),
  sessionTitle: $("sessionTitle"),
  sessionSub: $("sessionSub"),
  sessionStat: $("sessionStat"),
  thread: $("thread"),
  suggests: $("suggests"),
  form: $("composerForm"),
  input: $("composerInput"),
  sendBtn: $("sendBtn"),
  contextStamp: $("contextStamp"),
  athleteCanvas: $("athleteCanvas"),
  athleteBubble: $("athleteBubble"),
  athleteName: $("athleteName"),
  athleteTier: $("athleteTier"),
  athleteBlurb: $("athleteBlurb"),
  meterFill: $("meterFill"),
  meterLegend: $("meterLegend"),
  traits: $("traits"),
  memoryList: $("memoryList"),
  memoryCount: $("memoryCount"),
  toast: $("toast"),
  intro: $("intro"),
  introCanvas: $("introCanvas"),
  introSkip: $("introSkip"),
};

const state = {
  demo: false,
  agent: null,
  athletes: [],
  active: null,             // { id, name, store_id }
  athlete: null,            // derived figure
  memory: { entries: [], store_id: null, updated_at: null },
  conversations: [],
  conversationId: null,
  messages: [],
  suggests: [],
  busy: false,
  streamText: "",
  streamBody: null,
};

let stage = null;
let introStage = null;
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ── helpers ─────────────────────────────────────────────────────── */

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Just enough inline markup for the coach's replies. Escaped first. */
function inline(text) {
  return esc(text)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function ago(iso) {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const s = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  if (d === 1) return "yesterday";
  if (d < 30) return `${d} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

const shortId = (id) =>
  !id ? "—" : id.length > 22 ? `${id.slice(0, 10)}…${id.slice(-8)}` : id;

let toastTimer = null;
function toast(message, iconName = "checkmark") {
  el.toast.innerHTML = `${icon(iconName, { size: 16 })}<span>${esc(message)}</span>`;
  el.toast.dataset.show = "true";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.dataset.show = "false"; }, 4000);
}

/* ── theme ───────────────────────────────────────────────────────── */

function surfaceColours() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  return {
    floor: v("--surface-4") || "#1F232C",
    floorEdge: v("--line-soft") || "#2A2F3A",
    shadow: v("--line-strong") || "#3A404D",
  };
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const toLight = theme === "dark";
  el.themeToggle.innerHTML = icon(toLight ? "light" : "asleep", { size: 20 });
  el.themeToggle.setAttribute("aria-label", `Switch to ${toLight ? "light" : "dark"} mode`);
  try { localStorage.setItem("tirma.theme", theme); } catch {}
  stage?.setSurface(surfaceColours());
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem("tirma.theme"); } catch {}
  applyTheme(saved || (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"));
}

/* ── the athlete ─────────────────────────────────────────────────── */

const SEVERITY_COLOUR = {
  critical: "var(--sem-critical)",
  warning: "var(--sem-warning)",
  info: "var(--sem-info)",
  success: "var(--sem-success)",
  muted: "var(--sem-muted)",
};

function renderAthlete(athlete) {
  if (!athlete) return;
  const previous = state.athlete;
  state.athlete = athlete;

  const tier = TIERS[Math.min(athlete.tier ?? 0, TIERS.length - 1)];
  el.athleteName.textContent = athlete.name || "Athlete";
  el.athleteTier.textContent = athlete.tier_label || tier.label;
  el.athleteBlurb.textContent = athlete.blurb || tier.blurb;

  const pct = Math.round((athlete.progress ?? 0) * 100);
  el.meterFill.style.width = `${Math.min(100, pct)}%`;
  const atTop = (athlete.tier ?? 0) >= TIERS.length - 1;
  const next = TIERS[Math.min((athlete.tier ?? 0) + 1, TIERS.length - 1)];
  const n = athlete.sessions_logged ?? 0;
  el.meterLegend.textContent = atTop
    ? `${n} sessions on record · top tier`
    : `${n} ${n === 1 ? "session" : "sessions"} on record · ${pct}% to ${next.label}`;

  const traits = athlete.traits || [];
  el.traits.innerHTML = traits.length
    ? traits.map((t) => `
        <li><button class="trait" type="button" data-memory="${esc(t.source_id || "")}"
              title="${esc(t.note || "From the memory store")} — click to find the memory">
          <span class="trait__dot" style="background:${SEVERITY_COLOUR[t.severity] || SEVERITY_COLOUR.muted}"></span>
          <span>${esc(t.label || TRAIT_LABELS[t.id] || t.id)}</span>
        </button></li>`).join("")
    : `<li class="rail__empty" style="padding:2px 0">Nothing on the athlete yet — the memory store is empty.</li>`;

  if (!stage) return;
  stage.setSpec({
    tier: athlete.tier ?? 0,
    progress: athlete.progress ?? 0,
    traits: traits.map((t) => t.id),
    mood: athlete.mood || "neutral",
    sessions_logged: n,
    plates: athlete.plates ?? 1,
  });

  if (previous && previous.name === athlete.name) {
    if ((athlete.tier ?? 0) > (previous.tier ?? 0)) {
      stage.celebrate();
      toast(`Level up · ${athlete.tier_label || tier.label}`, "trophy");
      say("LEVEL UP");
    } else {
      const before = new Set((previous.traits || []).map((t) => t.id));
      const gained = traits.filter((t) => !before.has(t.id));
      if (gained.length) say(gained[0].label.toLowerCase());
    }
  }
}

let bubbleTimer = null;
function say(text) {
  el.athleteBubble.textContent = text;
  el.athleteBubble.dataset.show = "true";
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => { el.athleteBubble.dataset.show = "false"; }, 1600);
}

/* ── the memory panel ────────────────────────────────────────────── */

const KIND_ICON = {
  injury: "healthCross",
  constraint: "warning",
  goal: "flash",
  progress: "trophy",
  preference: "user",
  profile: "notebook",
  program: "list",
};

function memoryNode(entry) {
  const li = document.createElement("li");
  li.className = "mem";
  li.dataset.kind = entry.kind || "profile";
  li.dataset.id = entry.id;
  if (entry.superseded_by) li.dataset.superseded = "true";

  const previous = entry.previous
    ? `<details class="mem__prev">
         <summary>${icon("renew", { size: 12 })} What this said before</summary>
         <p>${esc(entry.previous)}</p>
       </details>`
    : "";

  // A coach's training file runs long. Clamp it and let the reader open
  // it — the panel is a summary of the store, not a document viewer.
  const long = (entry.body || "").length > 240;
  if (long) li.dataset.clamped = "true";

  // Constraints closed inside a file that still holds live ones. This is
  // the reconciliation made visible: the knee is cleared, the wrist is not.
  const cleared = (entry.cleared || []).length
    ? `<p class="mem__cleared">${icon("checkmark", { size: 12 })}
         <span>cleared · ${entry.cleared.map(esc).join(" · ")}</span></p>`
    : "";

  li.innerHTML = `
    <div class="mem__top">
      ${icon(KIND_ICON[entry.kind] || "notebook", { size: 14 })}
      <span class="mem__path">${esc(entry.path)}</span>
      <span class="mem__kind">${esc(entry.kind || "note")}</span>
    </div>
    <p class="mem__title">${esc(entry.title || "")}</p>
    <p class="mem__body">${inline(entry.body || "")}</p>
    ${long ? `<button class="mem__more" type="button">Read the whole entry</button>` : ""}
    ${cleared}
    <p class="mem__foot">
      ${icon("time", { size: 12 })}<span>${esc(ago(entry.updated_at) || "on record")}</span>
      ${entry.superseded_by ? `<span>· ${esc(entry.superseded_by)}</span>` : ""}
    </p>
    ${previous}`;
  return li;
}

function renderMemory(memory, freshIds = []) {
  state.memory = memory || { entries: [] };
  const entries = state.memory.entries || [];
  el.memoryCount.textContent = `${entries.length} ${entries.length === 1 ? "memory" : "memories"}`;
  el.contextStamp.textContent = state.memory.updated_at
    ? `updated ${ago(state.memory.updated_at)}`
    : "";
  el.metaStore.textContent = shortId(state.memory.store_id);
  el.metaStore.title = state.memory.store_id || "";

  el.memoryList.replaceChildren(...entries.map(memoryNode));

  for (const id of freshIds) {
    const node = el.memoryList.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!node) continue;
    node.dataset.fresh = "true";
    const foot = node.querySelector(".mem__foot");
    if (foot) {
      const tag = document.createElement("span");
      tag.className = "mem__new";
      tag.innerHTML = `${icon("arrowUp", { size: 12 })}<span>just written</span>`;
      foot.prepend(tag);
    }
  }
  // Deliberately not scrolled into view: the athlete sits above the list
  // and is the other half of the change. Scrolling to the entry would
  // hide the thing the entry just altered.
  if (freshIds.length && !reduced) {
    setTimeout(() => {
      el.memoryList.querySelectorAll('[data-fresh="true"]')
        .forEach((n) => { n.dataset.fresh = "false"; });
    }, 3600);
  }
}

function highlightMemory(id) {
  if (!id) return;
  const node = el.memoryList.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!node) { toast("That memory is not in the store any more", "information"); return; }
  el.memoryList.querySelectorAll("[data-highlight]").forEach((n) => delete n.dataset.highlight);
  node.dataset.highlight = "true";
  node.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
  setTimeout(() => { delete node.dataset.highlight; }, 3200);
}

/* ── sessions rail ───────────────────────────────────────────────── */

function renderSessions() {
  el.sessionList.replaceChildren(...state.conversations.map((c) => {
    const li = document.createElement("li");
    const active = c.id === state.conversationId;
    li.innerHTML = `
      <button class="session" type="button" data-id="${esc(c.id)}" ${active ? 'aria-current="true"' : ""}>
        <p class="session__title">${esc(c.title)}</p>
        <p class="session__meta">
          <span>${esc(ago(c.started_at))}</span>
          <span>· ${c.message_count} msg</span>
          ${c.memory_writes
            ? `<span class="session__writes">${icon("book", { size: 12 })}${c.memory_writes}</span>`
            : ""}
        </p>
      </button>`;
    return li;
  }));
  el.railEmpty.hidden = state.conversations.length > 0;
  el.railNote.textContent = state.active
    ? `Every session reads and writes ${state.active.name}'s own memory store.`
    : "";
}

function renderSessionHeader() {
  const c = state.conversations.find((x) => x.id === state.conversationId);
  el.sessionTitle.textContent = c ? c.title : "New session";
  el.sessionSub.textContent = c
    ? `${c.id} · started ${ago(c.started_at)}`
    : "Nothing said yet";
  const writes = c?.memory_writes ?? 0;
  el.sessionStat.textContent = writes
    ? `${writes} memory ${writes === 1 ? "write" : "writes"} this session`
    : "no memory writes yet";
}

/* ── thread ──────────────────────────────────────────────────────── */

function messageNode(msg) {
  const div = document.createElement("div");
  div.className = `msg msg--${msg.role === "user" ? "user" : "agent"}`;
  div.dataset.id = msg.id || "";
  div.innerHTML = `
    <p class="msg__who">${msg.role === "user" ? "You" : "Tirma"}</p>
    <div class="msg__body">${inline(msg.text)}</div>`;
  return div;
}

function traceNode({ tool, target, is_memory, note }) {
  const div = document.createElement("div");
  div.className = `trace ${is_memory ? "" : "trace--read"}`;
  const writing = /write|edit|create|str_replace/i.test(tool || "");
  const label = is_memory ? `memory ${writing ? "written" : "read"}` : `tool · ${tool}`;
  div.innerHTML = `
    ${icon(is_memory ? (writing ? "notebook" : "book") : "flash", { size: 14 })}
    <span>${esc(label)}</span>
    ${target ? `<span class="trace__path">${esc(target)}</span>` : ""}
    ${note ? `<span class="trace__path">· ${esc(note)}</span>` : ""}`;
  return div;
}

const nearBottom = () =>
  el.thread.scrollHeight - el.thread.scrollTop - el.thread.clientHeight < 160;

function scrollThread(force = false) {
  if (force || nearBottom()) el.thread.scrollTop = el.thread.scrollHeight;
}

function renderThread() {
  if (!state.messages.length) {
    el.thread.innerHTML = `
      <div class="thread__empty">
        <h2>Tirma already knows this athlete.</h2>
        <p>Everything in the right-hand panel came out of earlier sessions.
        Say how training went, or report a niggle, and watch the memory
        store — and the athlete — change as it lands.</p>
      </div>`;
    return;
  }
  el.thread.replaceChildren(...state.messages.map(messageNode));
  scrollThread(true);
}

function append(node) {
  if (!state.messages.length && !el.thread.querySelector(".msg, .trace")) {
    el.thread.innerHTML = "";
  }
  el.thread.append(node);
  scrollThread();
  return node;
}

/* Working row. A real turn takes 30–90 s, so it counts up: a silent
   minute reads as broken, a counted one reads as work. */
let workTimer = null;
function showWorking() {
  hideWorking();
  const started = Date.now();
  const div = document.createElement("div");
  div.className = "msg msg--agent";
  div.id = "workingRow";
  div.innerHTML = `
    <p class="msg__who">Tirma</p>
    <div class="msg__body">
      <span class="typing"><i></i><i></i><i></i></span>
      <span class="working__clock" id="workingClock">reading the training file</span>
    </div>`;
  append(div);
  workTimer = setInterval(() => {
    const clock = $("workingClock");
    if (clock) clock.textContent = `working · ${Math.round((Date.now() - started) / 1000)}s`;
  }, 1000);
}

function hideWorking() {
  clearInterval(workTimer);
  workTimer = null;
  $("workingRow")?.remove();
}

function setBusy(busy) {
  state.busy = busy;
  el.sendBtn.disabled = busy;
  el.input.disabled = busy;
  el.sendBtn.querySelector("span").textContent = busy ? "Working…" : "Send message";
  el.suggests.querySelectorAll("button").forEach((b) => { b.disabled = busy; });
}

function renderSuggests() {
  el.suggests.innerHTML = (state.suggests || []).map((s) =>
    `<li><button class="btn btn--outline" type="button" data-say="${esc(s)}">${esc(s)}</button></li>`
  ).join("");
}

/* ── server ──────────────────────────────────────────────────────── */

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`${res.status} ${detail.slice(0, 200)}`);
  }
  return res.status === 204 ? null : res.json();
}

function setLive(name, label) {
  el.live.dataset.state = name;
  el.live.querySelector(".live__label").textContent = label;
}

/** Parse an SSE body off a fetch response. */
async function* frames(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      let event = "message";
      let data = "";
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (data) {
        try { yield { event, data: JSON.parse(data) }; } catch { /* keepalive */ }
      }
    }
  }
}

/* ── loading ─────────────────────────────────────────────────────── */

function adopt(payload) {
  if (payload.active) {
    state.active = payload.active;
    el.picker.value = payload.active.id;
  }
  if (payload.conversations) state.conversations = payload.conversations;
  if (payload.active_conversation_id) state.conversationId = payload.active_conversation_id;
  if (payload.messages) state.messages = payload.messages;
  if (payload.memory) renderMemory(payload.memory);
  if (payload.athlete) renderAthlete(payload.athlete);
  renderSessions();
  renderSessionHeader();
  renderThread();
}

async function boot() {
  const data = await api("/ui/api/bootstrap");
  state.demo = !!data.demo;
  state.agent = data.agent;
  state.athletes = data.athletes || [];
  state.suggests = data.suggests || [];

  el.metaAgent.textContent = shortId(data.agent?.id);
  el.metaAgent.title = data.agent?.id || "";
  el.picker.innerHTML = state.athletes
    .map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`)
    .join("");
  renderSuggests();

  if (!state.athletes.length) {
    el.thread.innerHTML = `
      <div class="thread__empty">
        <h2>No athlete yet.</h2>
        <p>Add one with the + beside the picker. Each athlete gets a memory
        store of their own, so one person's injuries can never turn up in
        someone else's plan.</p>
      </div>`;
    setLive("live", state.demo ? "Demo" : "Ready");
    return;
  }

  adopt(data);
  // Reset the previous-athlete comparison so the first render never
  // claims a level-up that only happened because the page loaded.
  state.athlete = null;
  renderAthlete(data.athlete);
  setLive("live", state.demo ? "Demo" : "Live");
  el.athleteBubble.dataset.show = "false";
}

async function switchAthlete(id) {
  setLive("connecting", "Loading");
  try {
    state.athlete = null;
    adopt(await api(`/ui/api/athletes/${encodeURIComponent(id)}`));
    setLive("live", state.demo ? "Demo" : "Live");
  } catch {
    setLive("offline", "Failed");
    toast("Could not load that athlete", "warning");
  }
}

async function addAthlete() {
  const name = prompt("Athlete's name");
  if (!name || !name.trim()) return;
  try {
    const data = await api("/ui/api/athletes", {
      method: "POST",
      body: JSON.stringify({ name: name.trim() }),
    });
    state.athletes.push({ id: data.active.id, name: data.active.name, store_id: data.active.store_id });
    el.picker.innerHTML = state.athletes
      .map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`)
      .join("");
    state.athlete = null;
    adopt(data);
    toast(`${data.active.name} has a memory store of their own`, "add");
    el.input.focus();
  } catch (err) {
    toast("Could not add that athlete", "warning");
  }
}

async function openSession(id) {
  try {
    const data = await api(`/ui/api/conversations/${encodeURIComponent(id)}`);
    state.conversationId = id;
    state.messages = data.messages || [];
    renderSessions();
    renderSessionHeader();
    renderThread();
  } catch {
    toast("Could not open that session", "warning");
  }
}

async function newSession() {
  if (!state.active) return;
  const data = await api("/ui/api/conversations", {
    method: "POST",
    body: JSON.stringify({ client_id: state.active.id }),
  });
  state.conversations.unshift(data.conversation);
  state.conversationId = data.conversation.id;
  state.messages = [];
  renderSessions();
  renderSessionHeader();
  renderThread();
  el.input.focus();
}

/* ── the turn ────────────────────────────────────────────────────── */

async function send(text) {
  const body = text.trim();
  if (!body || state.busy || !state.active) return;

  if (!state.conversationId) await newSession();

  setBusy(true);
  el.input.value = "";
  autogrow();

  const mine = { id: `local-${Date.now()}`, role: "user", text: body };
  state.messages.push(mine);
  append(messageNode(mine));
  showWorking();

  let replyNode = null;
  let reply = "";
  let failed = null;

  try {
    const res = await fetch(
      `/ui/api/conversations/${encodeURIComponent(state.conversationId)}/messages`,
      { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: body }) },
    );
    if (!res.ok || !res.body) throw new Error(String(res.status));

    for await (const { event, data } of frames(res)) {
      switch (event) {
        case "tool_use":
          hideWorking();
          append(traceNode(data));
          if (data.is_memory && /write|edit|create/i.test(data.tool || "")) say("noted");
          if (!replyNode) showWorking();
          break;

        case "message":
          hideWorking();
          if (!replyNode) {
            replyNode = append(messageNode({ id: `reply-${Date.now()}`, role: "agent", text: "" }));
          }
          reply += data.text || "";
          replyNode.querySelector(".msg__body").innerHTML = inline(reply);
          scrollThread();
          break;

        case "memory.updated":
          renderMemory(data.memory, data.fresh_ids || []);
          break;

        case "athlete.updated":
          renderAthlete(data.athlete);
          break;

        case "conversation.updated": {
          const i = state.conversations.findIndex((c) => c.id === data.conversation.id);
          if (i >= 0) state.conversations[i] = data.conversation;
          else state.conversations.unshift(data.conversation);
          renderSessions();
          renderSessionHeader();
          break;
        }

        case "error":
          failed = data.detail || "the turn did not finish";
          break;

        case "done":
          if (data.answer && !reply) {
            reply = data.answer;
            if (!replyNode) {
              replyNode = append(messageNode({ id: "reply", role: "agent", text: "" }));
            }
            replyNode.querySelector(".msg__body").innerHTML = inline(reply);
          }
          break;
      }
    }
  } catch {
    failed = failed || "the message did not reach Tirma";
  }

  hideWorking();
  setBusy(false);

  if (reply) state.messages.push({ id: "reply", role: "agent", text: reply });

  if (failed && !reply) {
    // The user's text goes back in the box. Losing what someone typed
    // because a turn fell over is not acceptable.
    const node = append(messageNode({
      id: `err-${Date.now()}`, role: "agent",
      text: `That turn did not finish — ${failed}. Your message is back in the box, so you can send it again.`,
    }));
    node.dataset.error = "true";
    el.input.value = body;
    autogrow();
  } else if (failed) {
    toast("The turn ended early — part of the reply may be missing", "warning");
  }

  el.input.focus();
}

/* ── brand intro ─────────────────────────────────────────────────── */

let introTimer = null;

function openIntro() {
  el.intro.hidden = false;
  el.intro.dataset.closing = "false";
  if (!introStage) {
    introStage = new AvatarStage(el.introCanvas, { scale: 5, autoScale: false, period: 1500 });
    introStage.setSurface({ floor: "#181B22", floorEdge: "#2A2F3A", shadow: "#000000" });
    introStage.setSpec({
      tier: 3, progress: 0.5, plates: 2, mood: "grin",
      traits: ["wrist_wrap", "headband", "belt"],
    });
  }
  introStage.start();
  el.introSkip.focus();
  clearTimeout(introTimer);
  introTimer = setTimeout(closeIntro, reduced ? 1500 : 3800);
}

function closeIntro() {
  clearTimeout(introTimer);
  if (el.intro.hidden) return;
  el.intro.dataset.closing = "true";
  setTimeout(() => {
    el.intro.hidden = true;
    introStage?.stop();
    el.input.focus({ preventScroll: true });
  }, reduced ? 0 : 320);
}

/* ── composer plumbing ───────────────────────────────────────────── */

function autogrow() {
  el.input.style.height = "auto";
  el.input.style.height = `${Math.min(200, el.input.scrollHeight)}px`;
}

/* ── boot ────────────────────────────────────────────────────────── */

function wire() {
  el.themeToggle.addEventListener("click", () =>
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));

  el.replayIntro.innerHTML = icon("restart", { size: 20 });
  el.replayIntro.addEventListener("click", openIntro);

  el.newAthlete.innerHTML = icon("add", { size: 20 });
  el.newAthlete.addEventListener("click", addAthlete);

  el.newSession.innerHTML = icon("add", { size: 20 });
  el.newSession.addEventListener("click", () =>
    newSession().catch(() => toast("Could not start a session", "warning")));

  el.sendBtn.insertAdjacentHTML("afterbegin", icon("send", { size: 16 }));

  el.picker.addEventListener("change", (e) => switchAthlete(e.target.value));

  el.sessionList.addEventListener("click", (e) => {
    const btn = e.target.closest(".session");
    if (btn && btn.dataset.id !== state.conversationId) openSession(btn.dataset.id);
  });

  el.traits.addEventListener("click", (e) => {
    const btn = e.target.closest(".trait");
    if (btn) highlightMemory(btn.dataset.memory);
  });

  el.memoryList.addEventListener("click", (e) => {
    const btn = e.target.closest(".mem__more");
    if (!btn) return;
    const card = btn.closest(".mem");
    const open = card.dataset.clamped === "false";
    card.dataset.clamped = open ? "true" : "false";
    btn.textContent = open ? "Read the whole entry" : "Show less";
  });

  el.suggests.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-say]");
    if (btn) send(btn.dataset.say);
  });

  el.form.addEventListener("submit", (e) => { e.preventDefault(); send(el.input.value); });

  el.input.addEventListener("input", autogrow);
  el.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send(el.input.value);
    }
  });

  el.introSkip.addEventListener("click", closeIntro);
  el.intro.addEventListener("click", (e) => { if (e.target === el.intro) closeIntro(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !el.intro.hidden) closeIntro();
  });

  window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", (e) => {
    let saved = null;
    try { saved = localStorage.getItem("tirma.theme"); } catch {}
    if (!saved) applyTheme(e.matches ? "light" : "dark");
  });
}

function bootAvatar() {
  stage = new AvatarStage(el.athleteCanvas, { autoScale: true });
  stage.setSurface(surfaceColours());
  stage.onRep = (n) => {
    // An occasional grunt. Sparse on purpose — character, not a notification.
    if (n % 5 === 0) say(AvatarStage.randomGrunt());
  };
  stage.start();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stage.stop(); else stage.start();
  });
}

async function main() {
  initTheme();
  wire();
  bootAvatar();

  if (new URLSearchParams(location.search).get("intro") !== "0") openIntro();

  try {
    await boot();
  } catch (err) {
    setLive("offline", "No server");
    el.thread.innerHTML = `
      <div class="thread__empty">
        <h2>Tirma is not answering.</h2>
        <p>The page loaded but the API behind it did not. Start it from the
        repository root with <code>uvicorn api.main:app --reload</code> and
        reload this page.</p>
      </div>`;
  }

  // Keep the timestamps honest without a reload.
  setInterval(() => {
    if (state.memory.updated_at) {
      el.contextStamp.textContent = `updated ${ago(state.memory.updated_at)}`;
    }
    renderSessions();
  }, 30000);
}

main();
