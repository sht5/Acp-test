// Webview client. Talks to the local server over a WebSocket; the server
// talks ACP to Claude Code.

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null) n.append(c.nodeType ? c : document.createTextNode(String(c)));
  return n;
};
const desktop = window.desktop ?? null;
const token = new URLSearchParams(location.search).get("token") ?? "";

// ------------------------------------------------------------------ state
const state = {
  folder: null,
  home: "",
  allFolders: false,
  storedSessions: [], // from session/list
  open: new Map(), // sessionId -> { meta, transcript[], permissions[] }
  active: null, // sessionId
  agentReady: false,
  attachments: [], // {mimeType, data, url}
  mentions: new Set(), // relative paths mentioned via @
  rateLimits: {}, // plan usage limits, by window (five_hour, seven_day, ...)
  canSteer: false,
  canFork: false,
  // While Claude works, a new message is queued or steered into the turn.
  followUp: localStorage.getItem("followUp") === "steer" ? "steer" : "queue",
};

/** Per-session client state built from a server snapshot. */
const openState = (snap) => ({
  meta: snap,
  transcript: snap.transcript ?? [],
  permissions: snap.permissions ?? [],
  elicitations: snap.elicitations ?? [],
  queue: [], // prompts waiting for the turn to end
  loop: null, // an active /loop, from ScheduleWakeup / CronCreate tool calls
});

// --------------------------------------------------------------- transport
let ws;
let seq = 0;
const pending = new Map();
let connectedOnce = false;

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws?token=${encodeURIComponent(token)}`);
  ws.onopen = async () => {
    hideBanner();
    const hello = await rpc("hello");
    onHello(hello, connectedOnce);
    connectedOnce = true;
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === "response") {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result);
    } else if (msg.type === "event") {
      onEvent(msg.event, msg.data);
    }
  };
  ws.onclose = () => {
    for (const p of pending.values()) p.reject(new Error("Disconnected"));
    pending.clear();
    setStatus({ ready: false });
    showBanner("Disconnected from the local server. Reconnecting…", true);
    setTimeout(connect, 1500);
  };
}

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    if (ws?.readyState !== 1) return reject(new Error("Not connected"));
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function onHello(hello, isReconnect) {
  state.home = hello.home;
  setStatus(hello.status);
  // Rebuild knowledge of which sessions the agent still has open.
  const stillOpen = new Set(hello.openSessions.map((s) => s.sessionId));
  for (const id of [...state.open.keys()]) if (!stillOpen.has(id)) state.open.delete(id);
  if (!state.folder && hello.lastFolder) await setFolder(hello.lastFolder, { remember: false });
  else if (state.folder) await refreshSessions();
  else {
    renderSessionList();
    renderEmptySuggestions();
  }
  if (isReconnect && state.active) {
    const s = state.storedSessions.find((x) => x.sessionId === state.active);
    await openSession(state.active, s?.cwd ?? state.folder).catch(() => {});
  }
}

// ------------------------------------------------------------------ events
function onEvent(event, data) {
  switch (event) {
    case "status":
      setStatus(data);
      if (!data.ready) {
        state.open.clear();
        showBanner("Claude Code agent restarted. Re-opening the session…", false);
      } else if (state.active && !state.open.has(state.active)) {
        const s = state.storedSessions.find((x) => x.sessionId === state.active);
        openSession(state.active, s?.cwd ?? state.folder).then(hideBanner, () => {});
      }
      break;
    case "update": {
      const s = state.open.get(data.sessionId);
      if (!s) return; // not opened in this window (or still loading; snapshot will include it)
      s.transcript.push(data.update);
      if (data.sessionId === state.active) renderUpdate(data.update, true);
      break;
    }
    case "sessionMeta": {
      const s = state.open.get(data.sessionId);
      if (s) s.meta = { ...s.meta, ...data };
      if (data.sessionId === state.active) renderHeader();
      if (data.title) {
        const stored = state.storedSessions.find((x) => x.sessionId === data.sessionId);
        if (stored) stored.title = data.title;
        renderSessionList();
      }
      break;
    }
    case "busy": {
      const s = state.open.get(data.sessionId);
      if (s) s.meta.busy = data.busy;
      if (data.sessionId === state.active) renderBusy();
      renderSessionList();
      if (!data.busy) drainQueue(data.sessionId);
      break;
    }
    case "elicitation": {
      const s = state.open.get(data.sessionId);
      if (s) s.elicitations.push(data);
      if (data.sessionId === state.active) renderElicitation(data);
      notify("Claude has a question", data.message ?? "");
      break;
    }
    case "elicitationResolved": {
      const s = state.open.get(data.sessionId);
      if (s) s.elicitations = s.elicitations.filter((e) => e.id !== data.id);
      const card = document.querySelector(`[data-elicit="${data.id}"]`);
      if (card) resolveElicitationCard(card, data);
      break;
    }
    case "btw":
      onBtw(data);
      break;
    case "rateLimit":
      state.rateLimits = data;
      renderLimits();
      break;
    case "turnEnd":
      if (data.sessionId === state.active) {
        if (data.error) appendNote(`Error: ${data.error}`, true);
        else if (data.stopReason && data.stopReason !== "end_turn")
          appendNote(`Turn ended: ${data.stopReason.replace(/_/g, " ")}`);
      }
      if (!data.error) refreshSessions();
      break;
    case "permission": {
      const s = state.open.get(data.sessionId);
      if (s) s.permissions.push(data);
      if (data.sessionId === state.active) renderPermission(data);
      notify("Claude needs permission", data.toolCall?.title ?? "");
      break;
    }
    case "permissionResolved": {
      const s = state.open.get(data.sessionId);
      if (s) s.permissions = s.permissions.filter((p) => p.id !== data.id);
      const card = document.querySelector(`[data-perm="${data.id}"]`);
      if (card) resolveCard(card, data.optionId);
      break;
    }
    case "agentLog":
      console.warn("[agent]", data);
      if (/not logged in|unauthori|login/i.test(data)) {
        showBanner("Claude Code isn't authenticated. Run `claude` in a terminal and log in, then retry.", true);
      }
      break;
  }
}

// ------------------------------------------------------------------ status
function setStatus(status) {
  const { ready, agentInfo: info } = status;
  state.agentReady = ready;
  if (ready) {
    state.canSteer = Boolean(status.canSteer);
    state.canFork = Boolean(status.canFork);
    $("#follow-up").querySelector('option[value="steer"]').disabled = !state.canSteer;
  }
  if (status.rateLimits) {
    state.rateLimits = status.rateLimits;
    renderLimits();
  }
  const dot = $("#agent-status");
  dot.className = "status-dot " + (ready ? "ok" : "");
  dot.title = ready ? `${info?.title ?? "Agent"} ${info?.version ?? ""} — ready` : "Starting agent…";
}
function showBanner(text, isErr) {
  const b = $("#banner");
  b.textContent = text;
  b.className = "banner" + (isErr ? " err" : "");
}
function hideBanner() {
  $("#banner").className = "banner hidden";
}
function notify(title, body) {
  if (document.hasFocus() || !("Notification" in window)) return;
  if (Notification.permission === "granted") new Notification(title, { body });
  else if (Notification.permission !== "denied") Notification.requestPermission();
}

// ----------------------------------------------------------------- folders
const short = (p) => (p && state.home && p.startsWith(state.home) ? "~" + p.slice(state.home.length) : p);
const basename = (p) => (p || "").replace(/\/+$/, "").split(/[\\/]/).pop() || p;

async function setFolder(p, { remember = true } = {}) {
  try {
    const res = remember ? await rpc("folders.select", { path: p }) : { path: p };
    state.folder = res.path;
  } catch (err) {
    alert(err.message);
    return;
  }
  $("#folder-name").textContent = basename(state.folder);
  $("#folder-path").textContent = short(state.folder);
  $("#new-session").disabled = false;
  closeFolderModal();
  await refreshSessions();
}

async function openFolderModal() {
  $("#folder-modal").classList.remove("hidden");
  $("#folder-input").value = state.folder ? short(state.folder) : "";
  $("#folder-browser").classList.add("hidden");
  $("#folder-input").focus();
  const box = $("#folder-suggestions");
  box.textContent = "Loading suggestions…";
  try {
    const list = await rpc("folders.suggest");
    renderFolderSuggestions(box, list);
  } catch (err) {
    box.textContent = err.message;
  }
}
function closeFolderModal() {
  $("#folder-modal").classList.add("hidden");
}

const REASONS = {
  recent: "Recently opened here",
  claude: "Used with Claude Code",
  repo: "Git repositories in your code folders",
  home: "Home",
};
function renderFolderSuggestions(box, list) {
  box.textContent = "";
  for (const [reason, title] of Object.entries(REASONS)) {
    const items = list.filter((f) => f.reason === reason);
    if (!items.length) continue;
    box.append(el("div", { class: "group", text: title }));
    for (const f of items) {
      box.append(
        el(
          "div",
          { class: "folder-row", onclick: () => setFolder(f.path) },
          el("span", { text: "📁" }),
          el("span", { class: "n", text: f.name }),
          el("span", { class: "p", text: f.label }),
          f.sessions ? el("span", { class: "c", text: `${f.sessions} session${f.sessions > 1 ? "s" : ""}` }) : null,
        ),
      );
    }
  }
}

async function renderEmptySuggestions() {
  const grid = $("#empty-suggestions");
  grid.textContent = "";
  let list = [];
  try {
    list = await rpc("folders.suggest");
  } catch {
    return;
  }
  for (const f of list.slice(0, 9)) {
    grid.append(
      el(
        "div",
        { class: "suggestion-card", onclick: () => setFolder(f.path) },
        el("div", { class: "n" }, f.name, " ", el("span", { class: `tag ${f.reason}`, text: f.reason })),
        el("div", { class: "p", text: f.label }),
      ),
    );
  }
  grid.append(
    el(
      "div",
      { class: "suggestion-card", onclick: openFolderModal },
      el("div", { class: "n", text: "Other folder…" }),
      el("div", { class: "p", text: "Browse or type a path" }),
    ),
  );
}

async function browseFolder(p) {
  if (desktop?.pickFolder) {
    const picked = await desktop.pickFolder(state.folder ?? state.home);
    if (picked) setFolder(picked);
    return;
  }
  // No native dialog (plain browser): small in-app browser.
  const box = $("#folder-browser");
  box.classList.remove("hidden");
  let info;
  try {
    info = await rpc("folders.browse", { path: p ?? state.folder ?? state.home });
  } catch (err) {
    box.textContent = err.message;
    return;
  }
  box.textContent = "";
  box.append(
    el(
      "div",
      { class: "b-head" },
      el("button", { disabled: !info.parent, onclick: () => browseFolder(info.parent) }, "↑"),
      el("span", { class: "b-path", text: info.label }),
      el("button", { class: "primary", onclick: () => setFolder(info.path) }, "Use this folder"),
    ),
  );
  for (const d of info.dirs) {
    const full = info.path.replace(/\/$/, "") + "/" + d;
    box.append(
      el("div", { class: "folder-row", onclick: () => browseFolder(full) }, el("span", { text: "📁" }), el("span", { class: "n", text: d })),
    );
  }
}

// ---------------------------------------------------------------- sessions
async function refreshSessions() {
  if (!state.folder && !state.allFolders) return renderSessionList();
  try {
    state.storedSessions = await rpc("sessions.list", state.allFolders ? {} : { cwd: state.folder });
  } catch (err) {
    console.warn(err);
  }
  renderSessionList();
}

function timeAgo(iso) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

function renderSessionList() {
  const ul = $("#session-list");
  ul.textContent = "";
  const q = $("#session-filter").value.trim().toLowerCase();
  // Include sessions opened in this window that aren't stored yet (brand new).
  const rows = [...state.storedSessions];
  for (const [id, s] of state.open) {
    if (!rows.some((r) => r.sessionId === id) && (state.allFolders || s.meta.cwd === state.folder)) {
      rows.unshift({ sessionId: id, cwd: s.meta.cwd, title: s.meta.title, updatedAt: new Date().toISOString() });
    }
  }
  const filtered = rows.filter((r) => !q || (r.title ?? "").toLowerCase().includes(q) || (r.cwd ?? "").toLowerCase().includes(q));
  if (!filtered.length) {
    ul.append(el("li", { class: "empty-note", text: state.folder ? "No sessions in this folder yet." : "Choose a folder to see its sessions." }));
    return;
  }
  for (const r of filtered) {
    const open = state.open.get(r.sessionId);
    const title = open?.meta.title || r.title || "Untitled session";
    ul.append(
      el(
        "li",
        {
          class: r.sessionId === state.active ? "active" : "",
          title: `${title}\n${r.cwd}\n${r.sessionId}`,
          onclick: () => openSession(r.sessionId, r.cwd),
        },
        el("span", { class: "s-title", text: title }),
        el(
          "span",
          { class: "s-meta" },
          el("span", { text: timeAgo(r.updatedAt) }),
          state.allFolders ? el("span", { text: "· " + basename(r.cwd) }) : null,
          open?.meta.busy ? el("span", { class: "s-busy", text: "● working" }) : open ? el("span", { class: "s-open", text: "● open" }) : null,
        ),
      ),
    );
  }
}

async function newSession() {
  if (!state.folder) return openFolderModal();
  const btn = $("#new-session");
  btn.disabled = true;
  btn.textContent = "Starting…";
  try {
    const snap = await rpc("session.new", { cwd: state.folder });
    state.open.set(snap.sessionId, openState(snap));
    activate(snap.sessionId);
    renderSessionList();
  } catch (err) {
    alert(`Could not start a session: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "＋ New session";
  }
}

async function openSession(sessionId, cwd) {
  if (!state.open.has(sessionId)) {
    state.active = sessionId;
    showMain();
    $("#transcript").textContent = "";
    $("#transcript").append(el("div", { class: "note", text: "Loading session history…" }));
    renderSessionList();
    try {
      const snap = await rpc("session.load", { sessionId, cwd });
      snap.title ||= state.storedSessions.find((x) => x.sessionId === sessionId)?.title ?? null;
      state.open.set(sessionId, openState(snap));
    } catch (err) {
      $("#transcript").textContent = "";
      appendNote(`Could not load session: ${err.message}`, true);
      return;
    }
  }
  activate(sessionId);
}

function activate(sessionId) {
  state.active = sessionId;
  state.mentions.clear();
  showMain();
  renderHeader();
  renderTranscript();
  renderBusy();
  renderQueue();
  renderSessionList();
  $("#input").focus();
}

function showMain() {
  $("#empty").classList.add("hidden");
  $("#transcript").classList.remove("hidden");
  $("#composer").classList.remove("hidden");
  $("#session-header").classList.remove("hidden");
}

// ------------------------------------------------------------------ header
function renderHeader() {
  const s = state.open.get(state.active);
  if (!s) return;
  const m = s.meta;
  $("#session-title").textContent = m.title || "New session";
  $("#session-cwd").textContent = short(m.cwd ?? "");

  const modeSel = $("#mode-select");
  modeSel.textContent = "";
  const modes = m.modes?.availableModes ?? [];
  // Newer adapters also publish the mode as a config option; show it once.
  const modeIsConfig = (m.configOptions ?? []).some((o) => o.category === "mode" || o.id === "mode");
  modeSel.classList.toggle("hidden", !modes.length || modeIsConfig);
  for (const mode of modes) {
    modeSel.append(el("option", { value: mode.id, title: mode.description ?? "", selected: mode.id === m.modes.currentModeId }, mode.name));
  }

  const box = $("#config-selects");
  box.textContent = "";
  for (const opt of m.configOptions ?? []) {
    if (opt.type !== "select" || !opt.options?.length) continue;
    const flat = flatOptions(opt);
    const sel = el("select", { title: opt.description ?? opt.name, "data-config": opt.id });
    for (const o of flat) {
      sel.append(el("option", { value: o.value, title: o.description ?? "", selected: o.value === opt.currentValue }, `${opt.name}: ${o.name}`));
    }
    sel.onchange = () =>
      rpc("session.setConfig", { sessionId: state.active, configId: opt.id, value: sel.value }).catch((e) => appendNote(e.message, true));
    box.append(sel);
  }

  renderContextMeter();
  renderLimits();
  renderLoop();
}

/** Select options can be grouped; flatten them. */
const flatOptions = (opt) => (opt.options ?? []).flatMap((o) => (o.options ? o.options : [o]));
const modelOption = (m) => (m?.configOptions ?? []).find((o) => o.category === "model" || o.id === "model");

$("#mode-select").onchange = (e) =>
  rpc("session.setMode", { sessionId: state.active, modeId: e.target.value }).catch((err) => appendNote(err.message, true));

/** Context window bar, with a Compact button (/compact). */
function renderContextMeter() {
  const u = state.open.get(state.active)?.meta.usage;
  const box = $("#context-meter");
  box.classList.toggle("hidden", !u?.size);
  if (!u?.size) return;
  const pct = Math.min(100, Math.round((u.used / u.size) * 100));
  const bar = $("#context-bar");
  bar.style.width = pct + "%";
  bar.className = "bar-fill" + (pct >= 85 ? " err" : pct >= 65 ? " warn" : "");
  $("#context-pct").textContent = `${pct}% context${u.cost ? ` · $${u.cost.amount.toFixed(2)}` : ""}`;
  box.title = `${u.used.toLocaleString()} / ${u.size.toLocaleString()} tokens in the context window`;
}

// Plan usage limits (Claude Code reports them with each usage update).
const LIMIT_LABEL = {
  five_hour: "5h",
  seven_day: "week",
  seven_day_opus: "week (Opus)",
  seven_day_sonnet: "week (Sonnet)",
  seven_day_overage_included: "week",
  overage: "extra usage",
};
const pctOf = (v) => (typeof v !== "number" ? null : Math.round(v <= 1.5 ? v * 100 : v));
const msOf = (t) => (typeof t !== "number" ? null : t < 1e12 ? t * 1000 : t);
function resetText(t) {
  const ms = msOf(t);
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
}
function renderLimits() {
  const chip = $("#limits");
  const entries = Object.entries(state.rateLimits ?? {});
  chip.classList.toggle("hidden", !entries.length || !state.active);
  if (!entries.length) return;
  // Show the window that is closest to its limit.
  const worst = entries
    .map(([type, info]) => ({ type, info, pct: pctOf(info.utilization) }))
    .sort((a, b) => (b.info.status === "rejected") - (a.info.status === "rejected") || (b.pct ?? -1) - (a.pct ?? -1))[0];
  const label = LIMIT_LABEL[worst.type] ?? worst.type.replace(/_/g, " ");
  chip.textContent =
    worst.info.status === "rejected"
      ? `⛔ ${label} limit reached${worst.info.resetsAt ? ` · resets ${resetText(worst.info.resetsAt)}` : ""}`
      : `${label} limit ${worst.pct != null ? worst.pct + "%" : "OK"}`;
  chip.className = "chip-btn" + (worst.info.status === "rejected" ? " err" : worst.info.status === "allowed_warning" || (worst.pct ?? 0) >= 80 ? " warn" : "");
  chip.title =
    entries
      .map(([type, i]) => `${LIMIT_LABEL[type] ?? type}: ${pctOf(i.utilization) ?? "?"}% used${i.resetsAt ? `, resets ${resetText(i.resetsAt)}` : ""} (${i.status})`)
      .join("\n") + "\n\nClick for /usage";
}

// /loop: Claude schedules its own wakeups (ScheduleWakeup) or a recurring
// task (CronCreate). Show that a loop is active, and offer to stop it.
function renderLoop() {
  const s = state.open.get(state.active);
  const chip = $("#loop-chip");
  const loop = s?.loop;
  chip.classList.toggle("hidden", !loop);
  if (!loop) return;
  const next = loop.next && loop.next > Date.now() ? ` · next ${resetText(loop.next)}` : "";
  $("#loop-text").textContent = loop.kind === "cron" ? `🔁 Loop ${loop.schedule ?? ""}` : `🔁 Loop active${next}`;
  chip.title = (loop.reason ? loop.reason + "\n\n" : "") + "Wakeups only fire while this app (and its agent) is running.";
}
setInterval(() => state.active && renderLoop(), 30000);

function trackLoop(s, call, live) {
  const tool = call._meta?.claudeCode?.toolName;
  const input = call.rawInput ?? {};
  if (tool === "ScheduleWakeup") {
    if (input.stop) s.loop = null;
    else if (input.delaySeconds) {
      s.loop = { kind: "wakeup", next: live ? Date.now() + input.delaySeconds * 1000 : null, reason: input.reason };
    }
  } else if (tool === "CronCreate" && input.cron) {
    s.loop = { kind: "cron", schedule: input.cron, reason: input.prompt };
  } else if (tool === "CronDelete") {
    s.loop = null;
  } else return;
  if (s === state.open.get(state.active)) renderLoop();
}

function stopLoop() {
  const s = state.open.get(state.active);
  if (!s) return;
  s.loop = null;
  renderLoop();
  submit(
    [{ type: "text", text: "Stop the active /loop now: cancel any scheduled wakeup or recurring task you created for it, and don't schedule more." }],
    { forceQueue: false },
  );
}

function renderBusy() {
  const busy = Boolean(state.open.get(state.active)?.meta.busy);
  $("#busy-indicator").classList.toggle("hidden", !busy);
  $("#stop").classList.toggle("hidden", !busy);
  $("#input").placeholder = busy
    ? state.followUp === "steer" && state.canSteer
      ? "Claude is working — your message joins the current turn (steer)…"
      : "Claude is working — your message waits in the queue…"
    : "Message Claude…  ( / for commands, @ for files, paste images )";
}

// -------------------------------------------------------------- transcript
// Updates render into a "context": the main transcript, or the log of a
// subagent (updates whose _meta.claudeCode.parentToolUseId names the Agent
// tool call that launched it). Consecutive chunks of the same kind (and
// messageId) merge into one block.
const main = { root: null, cursor: null, sub: false };
const toolNodes = new Map(); // toolCallId -> { node, call, sub? }
const compactions = new Map(); // compactionId -> note node
let planNode = null;

function renderTranscript() {
  const t = $("#transcript");
  t.textContent = "";
  main.root = t;
  main.cursor = null;
  toolNodes.clear();
  compactions.clear();
  planNode = null;
  const s = state.open.get(state.active);
  if (!s) return;
  s.loop = null;
  for (const u of s.transcript) renderUpdate(u, false);
  for (const p of s.permissions) renderPermission(p);
  for (const e of s.elicitations ?? []) renderElicitation(e);
  if (!s.transcript.length) {
    appendNote("New session — say hi, or type / to see commands and skills.");
    t.lastChild.id = "fresh-hint";
  }
  renderLoop();
  scrollToBottom(true);
}

function nearBottom() {
  const t = $("#transcript");
  return t.scrollHeight - t.scrollTop - t.clientHeight < 120;
}
function scrollToBottom(force) {
  const t = $("#transcript");
  if (force || nearBottom()) t.scrollTop = t.scrollHeight;
}

function ctxFor(u) {
  const parent = u._meta?.claudeCode?.parentToolUseId;
  const entry = parent && toolNodes.get(parent);
  if (!entry) return main;
  if (!entry.sub) {
    entry.sub = { root: el("div", { class: "subagent-log" }), cursor: null, sub: true, steps: 0, last: "" };
    drawTool(entry);
  }
  return entry.sub;
}

function renderUpdate(u, live) {
  const stick = nearBottom();
  $("#fresh-hint")?.remove();
  const ctx = ctxFor(u);
  switch (u.sessionUpdate) {
    case "user_message_chunk":
      appendUserContent(u, ctx);
      break;
    case "agent_message_chunk":
      appendText("agent", u, ctx);
      break;
    case "agent_thought_chunk":
      appendText("thought", u, ctx);
      break;
    case "tool_call":
    case "tool_call_update":
      upsertTool(u, ctx, live);
      break;
    case "plan":
      if (ctx === main) renderPlan(u.entries ?? []);
      break;
    case "plan_removed":
      planNode?.remove();
      planNode = null;
      break;
    case "notice":
      appendNote(noticeText(u), u.severity === "error" || u.severity === "warning");
      break;
    case "cursor_update":
      attachCursor(u);
      break;
    case "compaction_update":
      renderCompaction(u);
      break;
    default:
      // async task / state updates etc. are not rendered in this POC.
      break;
  }
  if (ctx.sub) noteSubStep(u, ctx);
  if (live && stick) scrollToBottom(true);
}

function noticeText(u) {
  const head = u.title ?? u.message ?? u.text ?? u.content?.text ?? "Notice";
  return u.description ? `${head} — ${u.description}` : head;
}

function contentToText(c) {
  if (!c) return "";
  if (c.type === "text") return c.text;
  if (c.type === "resource_link") return `@${c.name ?? c.uri}`;
  if (c.type === "resource") return `@${c.resource?.uri ?? "resource"}`;
  return "";
}

function appendUserContent(u, ctx) {
  const c = u.content;
  let bubble;
  const cur = ctx.cursor;
  if (cur?.kind === "user" && (!u.messageId || u.messageId === cur.messageId) && Boolean(u._steered) === Boolean(cur.steered)) {
    bubble = cur.node.querySelector(".bubble");
  } else {
    const wrap = el("div", { class: "msg user" + (ctx.sub ? " sub" : ""), "data-mid": u.messageId ?? null }, (bubble = el("div", { class: "bubble" })));
    if (u._steered) wrap.append(el("div", { class: "steer-tag", text: "steered into the running turn" }));
    if (!ctx.sub) {
      wrap.append(el("button", { class: "edit-btn hidden", title: "Edit from here: fork the session before this message and put it back in the composer", onclick: () => editFrom(wrap) }, "✎ Edit"));
      wrap.dataset.first = String(!main.root.querySelector(".msg.user:not(.sub)"));
      if (wrap.dataset.first === "true") wrap.querySelector(".edit-btn").classList.remove("hidden");
    }
    ctx.root.append(wrap);
    ctx.cursor = { kind: "user", messageId: u.messageId, node: wrap, steered: u._steered };
  }
  const wrap = bubble.parentElement;
  if (c.type === "image") {
    bubble.append(el("img", { src: `data:${c.mimeType};base64,${c.data}` }));
  } else if (c.type === "resource_link" || c.type === "resource") {
    bubble.append(el("span", { class: "chip", text: contentToText(c) }));
  } else if (c.type === "text") {
    // Replayed history inlines @-mentions as markdown file links.
    const text = c.text.replace(/\[(@[^\]]+)\]\(file:\/\/[^)]+\)/g, "$1");
    bubble.append(document.createTextNode(text));
    wrap.dataset.text = (wrap.dataset.text ?? "") + text;
  }
}

/**
 * The agent announces a cursor (a fork point) before each user message it
 * can fork at: in a replay right after that message, live when the prompt is
 * taken in. Attach it to that message's bubble to enable "Edit from here".
 */
function attachCursor(u) {
  if (!u.capabilities?.fork || !u.cursorId?.startsWith("before:")) return;
  const mid = u.anchor?.type === "user_message" && u.anchor.position === "before" ? u.anchor.messageId : null;
  const bubbles = [...main.root.querySelectorAll(".msg.user:not(.sub)")];
  const target =
    (mid && bubbles.find((b) => b.dataset.mid === mid)) || [...bubbles].reverse().find((b) => !b.dataset.cursor && b.dataset.first !== "true");
  if (!target) return;
  target.dataset.cursor = u.cursorId;
  target.querySelector(".edit-btn")?.classList.remove("hidden");
}

/** Edit from here: a fork that ends before this message (the original stays as it is). */
async function editFrom(wrap) {
  const s = state.open.get(state.active);
  if (!s) return;
  const text = wrap.dataset.text ?? "";
  const btn = wrap.querySelector(".edit-btn");
  btn.disabled = true;
  btn.textContent = "Forking…";
  try {
    const snap = wrap.dataset.cursor
      ? await rpc("session.fork", { sessionId: state.active, cursorId: wrap.dataset.cursor })
      : await rpc("session.new", { cwd: s.meta.cwd, like: state.active });
    snap.title ||= s.meta.title ? `${s.meta.title} (edit)` : null;
    state.open.set(snap.sessionId, openState(snap));
    activate(snap.sessionId);
    appendNote(`Forked from “${s.meta.title || "session"}” before this message. The original session is unchanged.`);
    input.value = text;
    autosize();
    refreshSessions();
  } catch (err) {
    appendNote(`Could not fork: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "✎ Edit";
  }
}

function renderCompaction(u) {
  const id = u.compactionId ?? "c";
  const status = u.status ?? u.state;
  const node = compactions.get(id) ?? el("div", { class: "compaction" });
  if (!node.isConnected) main.root.append(node);
  compactions.set(id, node);
  main.cursor = null;
  const summary = (u.summary ?? []).map(contentToText).join("");
  const label =
    status === "completed" ? "Conversation compacted" : status === "failed" ? `Compaction failed${u.error ? `: ${u.error}` : ""}` : status === "cancelled" ? "Compaction cancelled" : "Compacting conversation…";
  node.className = "compaction" + (status === "failed" ? " err" : "");
  if (summary) {
    const md = el("div", { class: "md" });
    renderMarkdown(md, summary);
    node.replaceChildren(el("details", {}, el("summary", { text: `✂ ${label} — show summary` }), md));
  } else {
    node.replaceChildren(el("span", { text: `✂ ${label}` }));
  }
}

function renderMarkdown(node, text) {
  const html = window.marked ? window.marked.parse(text, { breaks: false, gfm: true }) : text;
  node.innerHTML = window.DOMPurify ? window.DOMPurify.sanitize(html) : text;
  for (const a of node.querySelectorAll("a")) a.target = "_blank";
}

// Re-render streaming markdown at most once per frame.
const mdQueue = new Set();
let mdFrame = 0;
function scheduleMarkdown(c) {
  mdQueue.add(c);
  if (mdFrame) return;
  mdFrame = requestAnimationFrame(() => {
    mdFrame = 0;
    const stick = nearBottom();
    for (const x of mdQueue) {
      renderMarkdown(x.md, x.text);
      if (x.kind === "agent") decorateMcp(x);
    }
    mdQueue.clear();
    if (stick) scrollToBottom(true);
  });
}

function appendText(kind, u, ctx) {
  const text = contentToText(u.content);
  if (!text) return;
  const cur = ctx.cursor;
  if (cur?.kind === kind && (!u.messageId || !cur.messageId || u.messageId === cur.messageId)) {
    cur.text += text;
  } else {
    const md = el("div", { class: "md" });
    let node;
    if (kind === "thought") {
      node = el("details", { class: "thought" }, el("summary", { text: "Thinking" }), md);
    } else {
      node = el("div", { class: "msg agent" }, md);
    }
    ctx.root.append(node);
    ctx.cursor = { kind, messageId: u.messageId, node, md, text };
  }
  scheduleMarkdown(ctx.cursor);
}

// /mcp: Claude Code's adapter answers with a status list. Parse it and add
// buttons that run `/mcp reconnect|enable|disable <server>`.
function parseMcpStatus(text) {
  if (!text.includes("**MCP servers:**")) return null;
  const servers = [];
  let group = null;
  for (const line of text.split("\n")) {
    const head = line.match(/^\*\*([^*]+)\*\*\s*$/);
    if (head) {
      group = head[1].toLowerCase();
      continue;
    }
    const item = line.match(/^- `([^`]+)`/);
    if (item && group) servers.push({ name: item[1], group });
    const dis = line.match(/^\*\*Disabled:\*\*\s*(.*)$/);
    if (dis) for (const m of dis[1].matchAll(/`([^`]+)`/g)) servers.push({ name: m[1], group: "disabled" });
  }
  return servers;
}
function decorateMcp(x) {
  const servers = parseMcpStatus(x.text);
  x.node.querySelector(".mcp-actions")?.remove();
  if (!servers?.length) return;
  const run = (cmd) => submit([{ type: "text", text: cmd }]);
  const rows = servers.map((sv) =>
    el(
      "div",
      { class: "mcp-row" },
      el("span", { class: `mcp-dot ${sv.group.replace(/\s+/g, "-")}` }),
      el("code", { text: sv.name }),
      el("span", { class: "mcp-group", text: sv.group }),
      el(
        "span",
        { class: "mcp-btns" },
        sv.group === "disabled"
          ? el("button", { onclick: () => run(`/mcp enable ${sv.name}`) }, "Enable")
          : [
              sv.group !== "connected" ? el("button", { onclick: () => run(`/mcp reconnect ${sv.name}`) }, "Reconnect") : null,
              el("button", { onclick: () => run(`/mcp disable ${sv.name}`) }, "Disable"),
            ],
      ),
    ),
  );
  x.node.append(
    el(
      "div",
      { class: "mcp-actions" },
      rows,
      el("div", { class: "mcp-foot" }, el("button", { onclick: () => run("/mcp reconnect") }, "Reconnect all failing"), el("button", { onclick: () => run("/mcp") }, "Refresh")),
    ),
  );
}

const KIND_ICON = {
  read: "📖", edit: "✏️", delete: "🗑", move: "↔️", search: "🔍", execute: "⌘",
  think: "💭", fetch: "🌐", switch_mode: "🔀", other: "🔧",
};
const isAgentTool = (call) => ["Agent", "Task"].includes(call._meta?.claudeCode?.toolName);

function upsertTool(u, ctx, live) {
  let entry = toolNodes.get(u.toolCallId);
  if (!entry) {
    const node = el("div", { class: "tool" });
    ctx.root.append(node);
    entry = { node, call: {} };
    toolNodes.set(u.toolCallId, entry);
    ctx.cursor = null;
  }
  // tool_call_update only carries the fields that changed.
  for (const [k, v] of Object.entries(u)) if (v !== undefined && v !== null) entry.call[k] = v;
  drawTool(entry);
  if (ctx === main && u.sessionUpdate === "tool_call") {
    const s = state.open.get(state.active);
    if (s) trackLoop(s, entry.call, live);
  }
}

function noteSubStep(u, ctx) {
  // Keep the subagent card's summary line current: step count + latest step.
  const parent = toolNodes.get(u._meta.claudeCode.parentToolUseId);
  if (!parent) return;
  if (u.sessionUpdate === "tool_call") {
    ctx.steps++;
    ctx.last = u.title ?? "";
  } else if (u.sessionUpdate === "agent_message_chunk") ctx.last = "writing…";
  else return;
  const meta = parent.node.querySelector(".t-sub");
  if (meta) meta.textContent = `${ctx.steps} step${ctx.steps === 1 ? "" : "s"}${ctx.last ? " · " + ctx.last : ""}`;
}

function drawTool(entry) {
  const { node, call } = entry;
  const wasOpen = node.querySelector("details")?.open ?? false;
  const status = call.status ?? "pending";
  const agent = isAgentTool(call);
  const body = el("div", { class: "t-body" });
  if (call.locations?.length) {
    body.append(el("div", { class: "t-loc", text: call.locations.map((l) => short(l.path) + (l.line ? `:${l.line}` : "")).join("  ") }));
  }
  let hasContent = false;
  if (agent && call.rawInput?.prompt) {
    body.append(el("div", { class: "sub-prompt" }, el("b", { text: "Task: " }), call.rawInput.prompt.slice(0, 2000)));
    hasContent = true;
  }
  if (entry.sub) body.append(entry.sub.root); // subagent's own transcript
  for (const c of call.content ?? []) {
    if (c.type === "diff") {
      body.append(renderDiff(c));
      hasContent = true;
    } else if (c.type === "content") {
      const t = contentToText(c.content);
      if (t) {
        if (agent) {
          const md = el("div", { class: "md sub-result" });
          renderMarkdown(md, t.length > 20000 ? t.slice(0, 20000) + "\n… (truncated)" : t);
          body.append(el("div", { class: "sub-result-head", text: "Result" }), md);
        } else body.append(el("pre", { text: t.length > 20000 ? t.slice(0, 20000) + "\n… (truncated)" : t }));
        hasContent = true;
      }
    } else if (c.type === "terminal") {
      body.append(el("pre", { text: `[terminal ${c.terminalId}]` }));
    }
  }
  if (!hasContent && call.rawInput && Object.keys(call.rawInput).length) {
    body.append(el("pre", { text: JSON.stringify(call.rawInput, null, 2) }));
  }
  const title = agent
    ? `${call.rawInput?.subagent_type ?? "Subagent"}: ${call.rawInput?.description ?? call.title ?? ""}`
    : call.title ?? call.kind ?? "Tool";
  const done = ["completed", "failed"].includes(status);
  const steps = entry.sub ? `${entry.sub.steps} step${entry.sub.steps === 1 ? "" : "s"}${entry.sub.last && !done ? " · " + entry.sub.last : ""}` : "";
  const details = el(
    "details",
    { open: wasOpen },
    el(
      "summary",
      {},
      el("span", { class: "t-icon", text: agent ? "🤖" : KIND_ICON[call.kind] ?? KIND_ICON.other }),
      el("span", { class: "t-title", text: title }),
      agent ? el("span", { class: "t-sub", text: steps }) : null,
      el("span", { class: `t-status ${status}`, text: status.replace("_", " ") }),
    ),
    body,
  );
  node.className = "tool" + (agent ? " agent-tool" : "");
  node.replaceChildren(details);
}

// Small line diff (LCS) for tool-call diffs; falls back to -/+ for big files.
function renderDiff({ path, oldText, newText }) {
  const a = (oldText ?? "").split("\n");
  const b = (newText ?? "").split("\n");
  const box = el("div", { class: "diff" }, el("div", { class: "d-path", text: short(path) + (oldText == null ? " (new file)" : "") }));
  let ops = [];
  if (oldText == null) ops = b.map((l) => ["+", l]);
  else if (a.length * b.length > 400000) ops = [...a.map((l) => ["-", l]), ...b.map((l) => ["+", l])];
  else {
    const n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) (ops.push([" ", a[i]]), i++, j++);
      else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push(["-", a[i++]]);
      else ops.push(["+", b[j++]]);
    }
    while (i < n) ops.push(["-", a[i++]]);
    while (j < m) ops.push(["+", b[j++]]);
  }
  // Show changes with 3 lines of context.
  const keep = ops.map(() => false);
  ops.forEach(([t], k) => {
    if (t !== " ") for (let d = -3; d <= 3; d++) if (ops[k + d]) keep[k + d] = true;
  });
  let gap = false;
  ops.forEach(([t, line], k) => {
    if (!keep[k]) {
      if (!gap) box.append(el("div", { class: "d-gap", text: "⋯" }));
      gap = true;
      return;
    }
    gap = false;
    box.append(el("div", { class: "d-line" + (t === "+" ? " d-add" : t === "-" ? " d-del" : ""), text: `${t} ${line}` }));
  });
  return box;
}

function renderPlan(entries) {
  const icon = { completed: "☑", in_progress: "◐", pending: "☐" };
  const node = el(
    "div",
    { class: "plan" },
    el("h4", { text: "Plan" }),
    el("ul", {}, entries.map((e) => el("li", { class: e.status }, `${icon[e.status] ?? "☐"} ${e.content}`))),
  );
  if (planNode) planNode.replaceWith(node);
  else main.root.append(node);
  planNode = node;
  main.cursor = null;
}

function appendNote(text, isErr) {
  $("#transcript").append(el("div", { class: "note" + (isErr ? " err" : ""), text }));
  main.cursor = null;
  scrollToBottom(true);
}

// -------------------------------------------------------------- permission
function renderPermission(p) {
  const tc = p.toolCall ?? {};
  const detail = tc.rawInput ? JSON.stringify(tc.rawInput, null, 2) : (tc.content ?? []).map((c) => contentToText(c.content)).join("\n");
  const card = el(
    "div",
    { class: "permission", "data-perm": p.id },
    el("div", { class: "p-title", text: `🔐 ${tc.title ?? "Claude wants to use a tool"}` }),
    detail ? el("div", { class: "p-detail", text: detail.slice(0, 4000) }) : null,
    el(
      "div",
      { class: "p-actions" },
      (p.options ?? []).map((o) =>
        el(
          "button",
          {
            class: o.kind?.startsWith("allow") ? "primary" : "",
            "data-option": o.optionId,
            onclick: () => rpc("permission.respond", { id: p.id, optionId: o.optionId }),
          },
          o.name,
        ),
      ),
    ),
  );
  $("#transcript").append(card);
  main.cursor = null;
  scrollToBottom(true);
}

function resolveCard(card, optionId) {
  card.classList.add("resolved");
  const label = optionId ? card.querySelector(`[data-option="${CSS.escape(optionId)}"]`)?.textContent ?? optionId : null;
  card.querySelector(".p-actions")?.replaceWith(el("div", { class: "note", text: label ? `You chose: ${label}` : "Cancelled" }));
}

// ------------------------------------------------------------- elicitation
// AskUserQuestion (and MCP servers' forms) arrive as elicitation/create with
// a flat JSON schema: single-choice fields (oneOf), multi-choice (array of
// anyOf), and free-text "Other" fields (question_<n>_custom).
const PREVIEW_KEY = "_claude/askUserQuestionOption";

function renderElicitation(e) {
  const schema = e.requestedSchema ?? { properties: {} };
  const props = Object.entries(schema.properties ?? {});
  const required = new Set(schema.required ?? []);
  const fields = [];
  const form = el("form", { class: "elicit-form", onsubmit: (ev) => (ev.preventDefault(), submitForm("accept")) });

  for (const [key, p] of props) {
    const isCustom = /_custom$/.test(key);
    const field = el("div", { class: "e-field" + (isCustom ? " custom" : "") });
    const label = p.title && !isCustom ? p.title : null;
    if (label) field.append(el("div", { class: "e-title", text: label }));
    if (p.description && !isCustom) field.append(el("div", { class: "e-q", text: p.description }));
    const preview = el("pre", { class: "e-preview hidden" });

    const choice = (opts, multi) => {
      const list = el("div", { class: "e-options" });
      for (const o of opts) {
        const inputEl = el("input", { type: multi ? "checkbox" : "radio", name: key, value: o.const });
        inputEl.onchange = () => {
          const pv = o._meta?.[PREVIEW_KEY]?.preview;
          preview.textContent = pv ?? "";
          preview.classList.toggle("hidden", !pv || !inputEl.checked);
        };
        list.append(el("label", { class: "e-opt" }, inputEl, el("span", { class: "e-opt-text" }, el("b", { text: o.title ?? o.const }), o.description ? el("span", { text: o.description }) : null)));
      }
      return list;
    };

    if (p.type === "string" && (p.oneOf || p.enum)) {
      const opts = p.oneOf ?? p.enum.map((v, i) => ({ const: v, title: p.enumNames?.[i] ?? v }));
      field.append(choice(opts, false), preview);
      fields.push({ key, get: () => form.querySelector(`input[name="${CSS.escape(key)}"]:checked`)?.value });
    } else if (p.type === "array") {
      const opts = p.items?.anyOf ?? p.items?.oneOf ?? (p.items?.enum ?? []).map((v) => ({ const: v, title: v }));
      field.append(choice(opts, true), preview);
      fields.push({ key, get: () => [...form.querySelectorAll(`input[name="${CSS.escape(key)}"]:checked`)].map((i) => i.value) });
    } else if (p.type === "boolean") {
      const cb = el("input", { type: "checkbox", checked: p.default === true });
      field.append(el("label", { class: "e-opt" }, cb, el("span", { text: p.title ?? key })));
      fields.push({ key, get: () => cb.checked });
    } else if (p.type === "number" || p.type === "integer") {
      const inp = el("input", { type: "number", placeholder: p.title ?? key, value: p.default ?? null });
      field.append(inp);
      fields.push({ key, get: () => (inp.value === "" ? undefined : Number(inp.value)) });
    } else {
      const inp = el("input", { type: "text", placeholder: isCustom ? p.description ?? "Other…" : p.title ?? key, value: p.default ?? null });
      if (isCustom) field.append(el("span", { class: "e-other", text: "Other:" }));
      field.append(inp);
      fields.push({ key, get: () => (inp.value.trim() === "" ? undefined : inp.value) });
    }
    form.append(field);
  }

  const err = el("div", { class: "e-err hidden" });
  const submitForm = (action) => {
    if (action !== "accept") return rpc("elicitation.respond", { id: e.id, action });
    const content = {};
    for (const f of fields) {
      const v = f.get();
      if (v !== undefined && !(Array.isArray(v) && !v.length)) content[f.key] = v;
    }
    const missing = [...required].filter((k) => content[k] === undefined);
    if (missing.length) {
      err.textContent = `Please fill in: ${missing.join(", ")}`;
      err.classList.remove("hidden");
      return;
    }
    rpc("elicitation.respond", { id: e.id, action: "accept", content });
  };
  form.append(
    err,
    el(
      "div",
      { class: "p-actions" },
      el("button", { class: "primary", type: "submit" }, "Submit"),
      el("button", { type: "button", onclick: () => submitForm("decline"), title: "Skip these questions; Claude carries on" }, "Skip"),
      el("button", { type: "button", onclick: () => submitForm("cancel"), title: "Cancel the question (stops the tool call)" }, "Cancel"),
    ),
  );

  const card = el("div", { class: "permission elicit", "data-elicit": e.id }, el("div", { class: "p-title", text: `❓ ${e.message ?? "Claude has a question"}` }), form);
  $("#transcript").append(card);
  main.cursor = null;
  scrollToBottom(true);
  card.querySelector("input")?.focus();
}

function resolveElicitationCard(card, data) {
  card.classList.add("resolved");
  let text = data.action === "accept" ? "Answered" : data.action === "decline" ? "Skipped" : "Cancelled";
  if (data.action === "accept" && data.content) {
    const parts = Object.entries(data.content).map(([, v]) => (Array.isArray(v) ? v.join(", ") : String(v)));
    if (parts.length) text = `You answered: ${parts.join(" · ")}`;
  }
  card.querySelector("form")?.replaceWith(el("div", { class: "note", text }));
}

// ---------------------------------------------------------------- composer
const input = $("#input");

function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 260) + "px";
}

// Commands the app runs itself. Claude Code doesn't serve these to ACP
// clients (/clear), or they need UI the agent can't draw (/btw, /model).
const APP_COMMANDS = [
  { name: "btw", description: "Ask a side question without adding it to the conversation", input: { hint: "<question>" }, app: true },
  { name: "clear", description: "Start a fresh session in this folder, with the same model and mode", app: true },
  { name: "model", description: "Switch the model for this session", input: { hint: "[model]" }, app: true },
];

/** Build the prompt blocks from the composer and clear it. */
function takeComposer() {
  const s = state.open.get(state.active);
  const text = input.value;
  const blocks = [];
  if (text.trim()) blocks.push({ type: "text", text });
  for (const a of state.attachments) blocks.push({ type: "image", mimeType: a.mimeType, data: a.data });
  // @-mentioned files go along as resource links (Claude reads them itself).
  for (const rel of state.mentions) {
    if (!text.includes("@" + rel)) continue;
    const abs = s.meta.cwd.replace(/\/$/, "") + "/" + rel;
    blocks.push({ type: "resource_link", uri: "file://" + abs, name: rel });
  }
  input.value = "";
  state.attachments = [];
  state.mentions.clear();
  renderAttachments();
  autosize();
  return { text, blocks };
}

async function send() {
  const s = state.open.get(state.active);
  if (!s) return;
  if (!input.value.trim() && !state.attachments.length) return;
  closePopup();
  const cmd = input.value.trim().match(/^\/(btw|clear|model)(?:\s+([\s\S]*))?$/);
  if (cmd) {
    const [, name, arg = ""] = cmd;
    if (name === "model" && !arg.trim()) {
      // No model named: offer the list.
      input.value = "/model ";
      input.setSelectionRange(7, 7);
      return updatePopup();
    }
    if (name === "btw" && !arg.trim()) return appendNote("Usage: /btw <question>", true);
    takeComposer();
    if (name === "btw") return sideQuestion(arg.trim());
    if (name === "clear") return clearSession();
    if (name === "model") return setModel(arg.trim());
  }
  const { blocks } = takeComposer();
  submit(blocks);
}

/**
 * Send blocks as a prompt. While Claude is working the message is either
 * steered into the running turn (Claude Code's `_session/steering`) or held
 * in this window's queue and sent when the turn ends. Slash commands always
 * queue: Claude Code runs them between turns.
 */
async function submit(blocks, { sessionId = state.active, forceQueue } = {}) {
  const s = state.open.get(sessionId);
  if (!s) return;
  const isCommand = blocks[0]?.type === "text" && blocks[0].text.trimStart().startsWith("/");
  if (s.meta.busy) {
    const steer = !forceQueue && !isCommand && state.followUp === "steer" && state.canSteer;
    if (!steer) {
      s.queue.push(blocks);
      renderQueue();
      return;
    }
    try {
      await rpc("session.steer", { sessionId, blocks });
    } catch (err) {
      appendNote(`Steer failed (${err.message}); queued instead.`, true);
      s.queue.push(blocks);
      renderQueue();
    }
    return;
  }
  try {
    s.meta.busy = true; // until the server's busy event; keeps a fast 2nd send queued
    await rpc("session.prompt", { sessionId, blocks });
  } catch (err) {
    s.meta.busy = false;
    appendNote(`Send failed: ${err.message}`, true);
  }
}

/** The turn ended: send the next queued message. */
function drainQueue(sessionId) {
  const s = state.open.get(sessionId);
  if (!s || s.meta.busy || !s.queue.length) return;
  const next = s.queue.shift();
  if (sessionId === state.active) renderQueue();
  submit(next, { sessionId });
}

const blocksText = (blocks) =>
  blocks.map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : contentToText(b))).join(" ").trim();

function renderQueue() {
  const s = state.open.get(state.active);
  const box = $("#queue");
  box.textContent = "";
  const q = s?.queue ?? [];
  box.classList.toggle("hidden", !q.length);
  if (!q.length) return;
  box.append(el("div", { class: "q-head", text: `Queued — sent when Claude finishes (${q.length})` }));
  q.forEach((blocks, i) => {
    const isCommand = blocks[0]?.text?.trimStart().startsWith("/");
    box.append(
      el(
        "div",
        { class: "q-item" },
        el("span", { class: "q-text", text: blocksText(blocks) }),
        state.canSteer && !isCommand
          ? el("button", { title: "Send now, into the running turn", onclick: () => (q.splice(i, 1), renderQueue(), submit(blocks, { forceQueue: false })) }, "Steer now")
          : null,
        el(
          "button",
          {
            title: "Move back into the composer",
            onclick: () => {
              q.splice(i, 1);
              renderQueue();
              const t = blocks.find((b) => b.type === "text");
              input.value = t?.text ?? "";
              for (const b of blocks) if (b.type === "image") state.attachments.push({ mimeType: b.mimeType, data: b.data, url: `data:${b.mimeType};base64,${b.data}` });
              renderAttachments();
              autosize();
              input.focus();
            },
          },
          "Edit",
        ),
        el("button", { class: "icon-btn", title: "Remove", onclick: () => (q.splice(i, 1), renderQueue()) }, "✕"),
      ),
    );
  });
}

// /clear: Claude Code doesn't serve it over ACP. Start a new session with the
// same settings and switch to it; the old one stays in the sidebar.
async function clearSession() {
  const s = state.open.get(state.active);
  if (!s) return;
  try {
    const snap = await rpc("session.new", { cwd: s.meta.cwd, like: state.active });
    state.open.set(snap.sessionId, openState(snap));
    activate(snap.sessionId);
    appendNote("Context cleared: this is a new session with the same model and mode. The previous one is still in the sidebar.");
    refreshSessions();
  } catch (err) {
    appendNote(`/clear failed: ${err.message}`, true);
  }
}

// /model <name>: match against the model option's values and names.
async function setModel(query) {
  const s = state.open.get(state.active);
  const opt = modelOption(s?.meta);
  if (!opt) return appendNote("This agent publishes no model option.", true);
  const q = query.toLowerCase();
  const all = flatOptions(opt);
  const hit = all.find((o) => o.value.toLowerCase() === q || o.name.toLowerCase() === q) ?? all.find((o) => `${o.value} ${o.name}`.toLowerCase().includes(q));
  if (!hit) return appendNote(`No model matches “${query}”. Available: ${all.map((o) => o.name).join(", ")}`, true);
  try {
    await rpc("session.setConfig", { sessionId: state.active, configId: opt.id, value: hit.value });
    appendNote(`Model set to ${hit.name}`);
  } catch (err) {
    appendNote(`Could not set the model: ${err.message}`, true);
  }
}

// /btw: a side question answered in a throwaway fork of the session.
const btwCards = new Map(); // btwId -> {card, md}
async function sideQuestion(question) {
  const md = el("div", { class: "md", text: "…" });
  const card = el(
    "div",
    { class: "btw-card" },
    el("div", { class: "btw-head" }, el("span", { class: "btw-q", text: `btw: ${question}` }), el("button", { class: "icon-btn", title: "Dismiss", onclick: () => card.remove() }, "✕")),
    md,
  );
  $("#btw-stack").append(card);
  try {
    const { btwId } = await rpc("session.btw", { sessionId: state.active, question });
    btwCards.set(btwId, { card, md });
  } catch (err) {
    md.textContent = `Failed: ${err.message}`;
    card.classList.add("err");
  }
}
function onBtw(data) {
  const entry = btwCards.get(data.btwId);
  if (!entry) return;
  if (data.error) {
    entry.md.textContent = `Failed: ${data.error}`;
    entry.card.classList.add("err");
  } else if (data.text) renderMarkdown(entry.md, data.text);
  else if (!data.done) entry.md.textContent = "Thinking…";
  if (data.done) {
    entry.card.classList.add("done");
    if (!data.text && !data.error) entry.md.textContent = "(no answer)";
    btwCards.delete(data.btwId);
  }
}

$("#send").onclick = send;
$("#stop").onclick = () => rpc("session.cancel", { sessionId: state.active });

input.addEventListener("input", () => {
  autosize();
  updatePopup();
});
input.addEventListener("keydown", (e) => {
  if (popup.open) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      movePopup(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    // Enter on a command typed out in full runs it instead of completing it.
    const typedInFull = popup.kind === "command" && popup.items[popup.sel]?.key === input.value.trim();
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !typedInFull)) {
      if (popup.items.length) {
        e.preventDefault();
        acceptPopup();
        return;
      }
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closePopup();
      return;
    }
  }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  } else if (e.key === "Escape" && state.open.get(state.active)?.meta.busy) {
    e.preventDefault();
    rpc("session.cancel", { sessionId: state.active });
  }
});
input.addEventListener("click", updatePopup);

input.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (!files.length) return;
  e.preventDefault();
  for (const f of files) addImage(f);
});
$("#composer").addEventListener("dragover", (e) => e.preventDefault());
$("#composer").addEventListener("drop", (e) => {
  const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (!files.length) return;
  e.preventDefault();
  for (const f of files) addImage(f);
});

function addImage(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const url = reader.result;
    state.attachments.push({ mimeType: file.type, data: String(url).split(",")[1], url });
    renderAttachments();
  };
  reader.readAsDataURL(file);
}
function renderAttachments() {
  const box = $("#attachments");
  box.textContent = "";
  state.attachments.forEach((a, i) =>
    box.append(
      el(
        "div",
        { class: "attachment" },
        el("img", { src: a.url }),
        el("button", { onclick: () => (state.attachments.splice(i, 1), renderAttachments()) }, "×"),
      ),
    ),
  );
}

// ---------------------------------------------- autocomplete: / commands, @ files
const popup = { open: false, items: [], sel: 0, kind: null, range: null };
let fileReq = 0;

function tokenAtCaret() {
  const pos = input.selectionStart;
  const before = input.value.slice(0, pos);
  // "/model <query>": pick a model.
  const model = before.match(/^\/model\s+(\S*)$/);
  if (model) return { trigger: "model", query: model[1], start: 0, end: pos };
  const m = before.match(/(^|\s)([/@])([^\s]*)$/);
  if (!m) return null;
  const start = pos - m[3].length - 1;
  // Slash commands only at the very start of the message.
  if (m[2] === "/" && start !== 0) return null;
  return { trigger: m[2], query: m[3], start, end: pos };
}

/** The agent's commands plus the app's own; the app's win on a name clash. */
function allCommands(s) {
  const agent = (s.meta.commands ?? []).filter((c) => !APP_COMMANDS.some((a) => a.name === c.name));
  return [...agent, ...APP_COMMANDS];
}

async function updatePopup() {
  const tok = tokenAtCaret();
  const s = state.open.get(state.active);
  if (!tok || !s) return closePopup();
  if (tok.trigger === "model") {
    const opt = modelOption(s.meta);
    const q = tok.query.toLowerCase();
    const models = opt ? flatOptions(opt).filter((o) => `${o.value} ${o.name}`.toLowerCase().includes(q)) : [];
    showPopup(
      "model",
      tok,
      models.map((o) => ({ value: "", key: o.name + (o.value === opt.currentValue ? "  ✓" : ""), desc: o.description ?? o.value, model: o.value })),
      opt ? "No matching model" : "This agent publishes no model option",
    );
  } else if (tok.trigger === "/") {
    const q = tok.query.toLowerCase();
    const cmds = allCommands(s)
      .filter((c) => c.name.toLowerCase().includes(q))
      .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name));
    showPopup(
      "command",
      tok,
      cmds.map((c) => ({
        value: "/" + c.name + " ",
        key: "/" + c.name,
        desc: (c.input?.hint ? `[${c.input.hint}] ` : "") + (c.description ?? "") + (c.app ? "  · app" : ""),
        reopen: c.name === "model",
      })),
      cmds.length ? null : (s.meta.commands ?? []).length ? "No matching commands" : "Commands load after the session starts…",
    );
  } else {
    const req = ++fileReq;
    let files = [];
    try {
      files = await rpc("files.search", { cwd: s.meta.cwd, query: tok.query });
    } catch {}
    if (req !== fileReq) return;
    showPopup("file", tok, files.map((f) => ({ value: "@" + f + " ", key: f, desc: "", rel: f })), files.length ? null : "No matching files");
  }
}

const POPUP_TITLES = { command: "Commands & skills", file: "Files", model: "Models" };
function showPopup(kind, tok, items, emptyText) {
  Object.assign(popup, { open: true, kind, items, sel: 0, range: tok });
  const box = $("#popup");
  box.classList.remove("hidden");
  box.textContent = "";
  box.append(el("div", { class: "group", text: POPUP_TITLES[kind] }));
  if (!items.length) box.append(el("div", { class: "item", text: emptyText }));
  items.slice(0, 200).forEach((it, i) => {
    box.append(
      el(
        "div",
        {
          class: "item" + (i === popup.sel ? " sel" : ""),
          onmousedown: (e) => {
            e.preventDefault();
            popup.sel = i;
            acceptPopup();
          },
        },
        el("span", { class: "k", text: it.key }),
        el("span", { class: "d", text: it.desc }),
      ),
    );
  });
}
function movePopup(d) {
  if (!popup.items.length) return;
  popup.sel = (popup.sel + d + popup.items.length) % popup.items.length;
  const nodes = $("#popup").querySelectorAll(".item");
  nodes.forEach((n, i) => n.classList.toggle("sel", i === popup.sel));
  nodes[popup.sel]?.scrollIntoView({ block: "nearest" });
}
function acceptPopup() {
  const it = popup.items[popup.sel];
  if (!it) return closePopup();
  if (it.model) {
    // Picking a model applies it at once.
    const s = state.open.get(state.active);
    const opt = modelOption(s?.meta);
    input.value = "";
    autosize();
    closePopup();
    rpc("session.setConfig", { sessionId: state.active, configId: opt.id, value: it.model })
      .then(() => appendNote(`Model set to ${it.key.replace(/\s+✓$/, "")}`))
      .catch((err) => appendNote(err.message, true));
    return;
  }
  const { start, end } = popup.range;
  input.value = input.value.slice(0, start) + it.value + input.value.slice(end);
  const caret = start + it.value.length;
  input.setSelectionRange(caret, caret);
  if (it.rel) state.mentions.add(it.rel);
  closePopup();
  autosize();
  input.focus();
  if (it.reopen) updatePopup();
}
function closePopup() {
  popup.open = false;
  $("#popup").classList.add("hidden");
}
input.addEventListener("blur", () => setTimeout(closePopup, 150));

// -------------------------------------------------------------- wiring
$("#folder-button").onclick = openFolderModal;
$("#new-session").onclick = newSession;
$("#refresh-sessions").onclick = refreshSessions;
$("#session-filter").oninput = renderSessionList;
$("#all-folders").onchange = (e) => {
  state.allFolders = e.target.checked;
  refreshSessions();
};
$("#folder-browse").onclick = () => browseFolder();
$("#follow-up").value = state.followUp;
$("#follow-up").onchange = (e) => {
  state.followUp = e.target.value;
  localStorage.setItem("followUp", state.followUp);
  renderBusy();
};
$("#compact-btn").onclick = () => submit([{ type: "text", text: "/compact" }]);
$("#limits").onclick = () => submit([{ type: "text", text: "/usage" }]);
$("#mcp-btn").onclick = () => submit([{ type: "text", text: "/mcp" }]);
$("#loop-stop").onclick = stopLoop;
$("#folder-open-typed").onclick = () => $("#folder-input").value.trim() && setFolder($("#folder-input").value.trim());
$("#folder-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("#folder-open-typed").click();
  if (e.key === "Escape") closeFolderModal();
});
$("#folder-modal").addEventListener("click", (e) => {
  if (e.target.id === "folder-modal" || e.target.closest("[data-close]")) closeFolderModal();
});
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
    e.preventDefault();
    newSession();
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "o") {
    e.preventDefault();
    openFolderModal();
  }
});

connect();
