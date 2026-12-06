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
};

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
    setStatus(false);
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
  setStatus(hello.status.ready, hello.status.agentInfo);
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
      setStatus(data.ready, data.agentInfo);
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
      break;
    }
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
function setStatus(ready, info) {
  state.agentReady = ready;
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
    state.open.set(snap.sessionId, { meta: snap, transcript: snap.transcript ?? [], permissions: [] });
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
      state.open.set(sessionId, { meta: snap, transcript: snap.transcript ?? [], permissions: snap.permissions ?? [] });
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
    const flat = opt.options.flatMap((o) => (o.options ? o.options : [o])); // grouped options
    const sel = el("select", { title: opt.description ?? opt.name, "data-config": opt.id });
    for (const o of flat) {
      sel.append(el("option", { value: o.value, title: o.description ?? "", selected: o.value === opt.currentValue }, `${opt.name}: ${o.name}`));
    }
    sel.onchange = () =>
      rpc("session.setConfig", { sessionId: state.active, configId: opt.id, value: sel.value }).catch((e) => appendNote(e.message, true));
    box.append(sel);
  }

  const u = m.usage;
  $("#usage").textContent = u
    ? `${Math.round((u.used / u.size) * 100)}% context${u.cost ? ` · $${u.cost.amount.toFixed(2)}` : ""}`
    : "";
  $("#usage").title = u ? `${u.used.toLocaleString()} / ${u.size.toLocaleString()} tokens` : "";
}

$("#mode-select").onchange = (e) =>
  rpc("session.setMode", { sessionId: state.active, modeId: e.target.value }).catch((err) => appendNote(err.message, true));

function renderBusy() {
  const busy = Boolean(state.open.get(state.active)?.meta.busy);
  $("#busy-indicator").classList.toggle("hidden", !busy);
  $("#stop").classList.toggle("hidden", !busy);
}

// -------------------------------------------------------------- transcript
// Consecutive chunks of the same kind (and messageId) merge into one block.
let cursor = null; // { kind, messageId, node, text }
const toolNodes = new Map(); // toolCallId -> { node, call }
let planNode = null;

function renderTranscript() {
  const t = $("#transcript");
  t.textContent = "";
  cursor = null;
  toolNodes.clear();
  planNode = null;
  const s = state.open.get(state.active);
  if (!s) return;
  for (const u of s.transcript) renderUpdate(u, false);
  for (const p of s.permissions) renderPermission(p);
  if (!s.transcript.length) {
    appendNote("New session — say hi, or type / to see commands and skills.");
    $("#transcript").lastChild.id = "fresh-hint";
  }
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

function renderUpdate(u, live) {
  const stick = nearBottom();
  $("#fresh-hint")?.remove();
  switch (u.sessionUpdate) {
    case "user_message_chunk":
      appendUserContent(u);
      break;
    case "agent_message_chunk":
      appendText("agent", u);
      break;
    case "agent_thought_chunk":
      appendText("thought", u);
      break;
    case "tool_call":
    case "tool_call_update":
      upsertTool(u);
      break;
    case "plan":
      renderPlan(u.entries ?? []);
      break;
    case "plan_removed":
      planNode?.remove();
      planNode = null;
      break;
    case "notice":
      appendNote(noticeText(u));
      break;
    case "compaction_update":
      if (u.status === "completed" || u.state === "completed") appendNote("Conversation compacted");
      else if (u.status === "started" || u.state === "started") appendNote("Compacting conversation…");
      break;
    default:
      // subagent_update, session_message, etc. are not rendered in this POC.
      break;
  }
  if (live && stick) scrollToBottom(true);
}

function noticeText(u) {
  return u.message ?? u.text ?? u.content?.text ?? u.title ?? "Notice";
}

function contentToText(c) {
  if (!c) return "";
  if (c.type === "text") return c.text;
  if (c.type === "resource_link") return `@${c.name ?? c.uri}`;
  if (c.type === "resource") return `@${c.resource?.uri ?? "resource"}`;
  return "";
}

function appendUserContent(u) {
  const c = u.content;
  let bubble;
  if (cursor?.kind === "user" && (!u.messageId || u.messageId === cursor.messageId)) {
    bubble = cursor.node.querySelector(".bubble");
  } else {
    const wrap = el("div", { class: "msg user" }, (bubble = el("div", { class: "bubble" })));
    $("#transcript").append(wrap);
    cursor = { kind: "user", messageId: u.messageId, node: wrap };
  }
  if (c.type === "image") {
    bubble.append(el("img", { src: `data:${c.mimeType};base64,${c.data}` }));
  } else if (c.type === "resource_link" || c.type === "resource") {
    bubble.append(el("span", { class: "chip", text: contentToText(c) }));
  } else if (c.type === "text") {
    // Replayed history inlines @-mentions as markdown file links.
    bubble.append(document.createTextNode(c.text.replace(/\[(@[^\]]+)\]\(file:\/\/[^)]+\)/g, " $1")));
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
    for (const x of mdQueue) renderMarkdown(x.md, x.text);
    mdQueue.clear();
    if (stick) scrollToBottom(true);
  });
}

function appendText(kind, u) {
  const text = contentToText(u.content);
  if (!text) return;
  if (cursor?.kind === kind && (!u.messageId || !cursor.messageId || u.messageId === cursor.messageId)) {
    cursor.text += text;
  } else {
    const md = el("div", { class: "md" });
    let node;
    if (kind === "thought") {
      node = el("details", { class: "thought" }, el("summary", { text: "Thinking" }), md);
    } else {
      node = el("div", { class: "msg agent" }, md);
    }
    $("#transcript").append(node);
    cursor = { kind, messageId: u.messageId, node, md, text };
  }
  scheduleMarkdown(cursor);
}

const KIND_ICON = {
  read: "📖", edit: "✏️", delete: "🗑", move: "↔️", search: "🔍", execute: "⌘",
  think: "💭", fetch: "🌐", switch_mode: "🔀", other: "🔧",
};

function upsertTool(u) {
  let entry = toolNodes.get(u.toolCallId);
  if (!entry) {
    const node = el("div", { class: "tool" });
    $("#transcript").append(node);
    entry = { node, call: {} };
    toolNodes.set(u.toolCallId, entry);
    cursor = null;
  }
  // tool_call_update only carries the fields that changed.
  for (const [k, v] of Object.entries(u)) if (v !== undefined && v !== null) entry.call[k] = v;
  drawTool(entry);
}

function drawTool({ node, call }) {
  const wasOpen = node.querySelector("details")?.open ?? false;
  const status = call.status ?? "pending";
  const body = el("div", { class: "t-body" });
  if (call.locations?.length) {
    body.append(el("div", { class: "t-loc", text: call.locations.map((l) => short(l.path) + (l.line ? `:${l.line}` : "")).join("  ") }));
  }
  let hasContent = false;
  for (const c of call.content ?? []) {
    if (c.type === "diff") {
      body.append(renderDiff(c));
      hasContent = true;
    } else if (c.type === "content") {
      const t = contentToText(c.content);
      if (t) {
        body.append(el("pre", { text: t.length > 20000 ? t.slice(0, 20000) + "\n… (truncated)" : t }));
        hasContent = true;
      }
    } else if (c.type === "terminal") {
      body.append(el("pre", { text: `[terminal ${c.terminalId}]` }));
    }
  }
  if (!hasContent && call.rawInput && Object.keys(call.rawInput).length) {
    body.append(el("pre", { text: JSON.stringify(call.rawInput, null, 2) }));
  }
  const details = el(
    "details",
    { open: wasOpen },
    el(
      "summary",
      {},
      el("span", { class: "t-icon", text: KIND_ICON[call.kind] ?? KIND_ICON.other }),
      el("span", { class: "t-title", text: call.title ?? call.kind ?? "Tool" }),
      el("span", { class: `t-status ${status}`, text: status.replace("_", " ") }),
    ),
    body,
  );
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
  else $("#transcript").append(node);
  planNode = node;
  cursor = null;
}

function appendNote(text, isErr) {
  $("#transcript").append(el("div", { class: "note" + (isErr ? " err" : ""), text }));
  cursor = null;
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
  cursor = null;
  scrollToBottom(true);
}

function resolveCard(card, optionId) {
  card.classList.add("resolved");
  const label = optionId ? card.querySelector(`[data-option="${CSS.escape(optionId)}"]`)?.textContent ?? optionId : null;
  card.querySelector(".p-actions")?.replaceWith(el("div", { class: "note", text: label ? `You chose: ${label}` : "Cancelled" }));
}

// ---------------------------------------------------------------- composer
const input = $("#input");

function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 260) + "px";
}

async function send() {
  const s = state.open.get(state.active);
  if (!s) return;
  const text = input.value;
  if (!text.trim() && !state.attachments.length) return;
  closePopup();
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
  try {
    await rpc("session.prompt", { sessionId: state.active, blocks });
  } catch (err) {
    appendNote(`Send failed: ${err.message}`, true);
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
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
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
  const m = before.match(/(^|\s)([/@])([^\s]*)$/);
  if (!m) return null;
  const start = pos - m[3].length - 1;
  // Slash commands only at the very start of the message.
  if (m[2] === "/" && start !== 0) return null;
  return { trigger: m[2], query: m[3], start, end: pos };
}

async function updatePopup() {
  const tok = tokenAtCaret();
  const s = state.open.get(state.active);
  if (!tok || !s) return closePopup();
  if (tok.trigger === "/") {
    const q = tok.query.toLowerCase();
    const cmds = (s.meta.commands ?? [])
      .filter((c) => c.name.toLowerCase().includes(q))
      .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name));
    showPopup(
      "command",
      tok,
      cmds.map((c) => ({
        value: "/" + c.name + " ",
        key: "/" + c.name,
        desc: (c.input?.hint ? `[${c.input.hint}] ` : "") + (c.description ?? ""),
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

function showPopup(kind, tok, items, emptyText) {
  Object.assign(popup, { open: true, kind, items, sel: 0, range: tok });
  const box = $("#popup");
  box.classList.remove("hidden");
  box.textContent = "";
  box.append(el("div", { class: "group", text: kind === "command" ? "Commands & skills" : "Files" }));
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
  const { start, end } = popup.range;
  input.value = input.value.slice(0, start) + it.value + input.value.slice(end);
  const caret = start + it.value.length;
  input.setSelectionRange(caret, caret);
  if (it.rel) state.mentions.add(it.rel);
  closePopup();
  autosize();
  input.focus();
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
