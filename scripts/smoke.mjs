// End-to-end smoke test against real local Claude Code (needs a Claude login).
// Starts the server, then drives it over the same WebSocket protocol the UI uses:
// folder suggestions -> new session -> slash commands -> a prompt that needs a
// tool permission -> list sessions -> load the session in a fresh server.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import WebSocket from "ws";
import { startServer } from "../server/index.js";

const quiet = { info() {}, warn() {}, error: console.error };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-smoke-"));
execFileSync("git", ["init", "-q"], { cwd: dir });
fs.writeFileSync(path.join(dir, "README.md"), "# smoke\n");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-smoke-data-"));

function client(url) {
  const ws = new WebSocket(url.replace("http", "ws").replace("/?", "/ws?"));
  let seq = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "response") {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
    } else for (const l of listeners) l(m.event, m.data);
  });
  return {
    ready: new Promise((r) => ws.on("open", r)),
    rpc: (method, params) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      }),
    waitFor: (pred, ms = 180000) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timeout")), ms);
        const l = (ev, data) => {
          if (pred(ev, data)) {
            clearTimeout(t);
            listeners.delete(l);
            resolve(data);
          }
        };
        listeners.add(l);
      }),
    on: (l) => listeners.add(l),
    close: () => ws.close(),
  };
}

const ok = (cond, msg) => {
  if (!cond) throw new Error("FAIL: " + msg);
  console.log("✓", msg);
};

// Bad token must be rejected.
let srv = await startServer({ dataDir, log: quiet });
await new Promise((resolve) => {
  const bad = new WebSocket(`ws://127.0.0.1:${srv.port}/ws?token=nope`);
  bad.on("error", () => resolve());
  bad.on("open", () => {
    throw new Error("FAIL: bad token accepted");
  });
});
console.log("✓ rejects a bad token");

let c = client(srv.url);
await c.ready;
const hello = await c.rpc("hello");
ok(hello.home === os.homedir(), "hello");

await c.rpc("folders.select", { path: dir });
const sugg = await c.rpc("folders.suggest");
ok(sugg[0]?.path === dir && sugg[0].reason === "recent", `folder suggestions (${sugg.length}: ${[...new Set(sugg.map((s) => s.reason))]})`);

const files = await c.rpc("files.search", { cwd: dir, query: "read" });
ok(files.includes("README.md"), "@-mention file search");

const metaP = c.waitFor((ev, d) => ev === "sessionMeta" && d.commands?.length);
const snap = await c.rpc("session.new", { cwd: dir });
ok(snap.sessionId && snap.modes?.availableModes?.length, `new session ${snap.sessionId}, modes: ${snap.modes.availableModes.map((m) => m.id)}`);
const meta = await metaP;
const names = meta.commands.map((x) => x.name);
ok(names.length > 0, `slash commands: ${names.length} (e.g. ${names.filter((n) => ["compact", "init", "review", "context"].includes(n)).join(", ") || names.slice(0, 5).join(", ")})`);

// Built-in command runs on the agent side.
await c.rpc("session.prompt", { sessionId: snap.sessionId, blocks: [{ type: "text", text: "/context" }] });
let end = await c.waitFor((ev, d) => ev === "turnEnd" && d.sessionId === snap.sessionId);
ok(!end.error, `/context ran (stopReason ${end.stopReason})`);

// Ask for a write in Manual mode so a permission request comes back.
await c.rpc("session.setMode", { sessionId: snap.sessionId, modeId: "default" });
c.on((ev, d) => {
  if (ev === "permission") {
    const allow = d.options.find((o) => o.kind === "allow_once") ?? d.options[0];
    console.log(`  permission: "${d.toolCall?.title}" -> ${allow.name}`);
    c.rpc("permission.respond", { id: d.id, optionId: allow.optionId });
  }
});
const tools = new Set();
c.on((ev, d) => ev === "update" && d.update.sessionUpdate === "tool_call" && tools.add(d.update.kind));
await c.rpc("session.prompt", {
  sessionId: snap.sessionId,
  blocks: [{ type: "text", text: "Create a file named hello.txt containing exactly: hi from acp. Use the Write tool. Then say done." }],
});
end = await c.waitFor((ev, d) => ev === "turnEnd" && d.sessionId === snap.sessionId);
ok(!end.error && fs.existsSync(path.join(dir, "hello.txt")), `prompt with tool use + permission (tools: ${[...tools]})`);

const list = await c.rpc("sessions.list", { cwd: dir });
ok(list.some((s) => s.sessionId === snap.sessionId), `session listed: "${list[0]?.title}"`);
c.close();
await srv.close();

// Fresh server/agent: load the stored session and get its history replayed.
srv = await startServer({ dataDir, log: quiet });
c = client(srv.url);
await c.ready;
const loaded = await c.rpc("session.load", { sessionId: snap.sessionId, cwd: dir });
const kinds = [...new Set(loaded.transcript.map((u) => u.sessionUpdate))];
ok(loaded.transcript.length > 0, `loaded session replayed ${loaded.transcript.length} updates (${kinds})`);
await c.rpc("session.prompt", { sessionId: snap.sessionId, blocks: [{ type: "text", text: "What file did you create? One line." }] });
end = await c.waitFor((ev, d) => ev === "turnEnd" && d.sessionId === snap.sessionId);
ok(!end.error, "continued the loaded session");
c.close();
await srv.close();
console.log("\nAll smoke checks passed.");
process.exit(0);
