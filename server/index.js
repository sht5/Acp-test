// HTTP + WebSocket server between the webview and the ACP bridge.
//
// - Serves the static UI from /web (and marked/DOMPurify from node_modules).
// - Exposes a small JSON-RPC-ish protocol over a WebSocket at /ws.
// - Binds to 127.0.0.1 and requires a per-launch random token, because a
//   WebSocket is not covered by CORS: without it any web page open in a
//   browser could drive Claude Code on this machine.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { AcpBridge } from "./acp-bridge.js";
import { browse, expandHome, searchFiles, suggestFolders } from "./folders.js";
import { Store } from "./store.js";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "web");
// Their "exports" hide the UMD builds (and sometimes package.json), so find
// the package root from the main entry and point at the file directly.
const pkgDir = (name) => {
  let dir = path.dirname(require.resolve(name));
  while (!fs.existsSync(path.join(dir, "package.json"))) dir = path.dirname(dir);
  return dir;
};
const VENDOR = {
  "/vendor/marked.js": path.join(pkgDir("marked"), "lib", "marked.umd.js"),
  "/vendor/purify.js": path.join(pkgDir("dompurify"), "dist", "purify.js"),
};
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export async function startServer({
  port = 0,
  host = "127.0.0.1",
  dataDir = path.join(os.homedir(), ".claude-acp-desktop"),
  token = crypto.randomBytes(24).toString("hex"),
  log = console,
} = {}) {
  const store = new Store(dataDir);
  const bridge = new AcpBridge({ log });
  bridge.start().catch((err) => log.error?.("[acp] failed to start:", err));

  // ------------------------------------------------------------ static HTTP
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let file = VENDOR[url.pathname];
    if (!file) {
      const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      file = path.join(WEB, path.normalize(rel));
      if (!file.startsWith(WEB + path.sep)) {
        res.writeHead(403).end();
        return;
      }
    }
    try {
      const body = await fsp.readFile(file);
      res.writeHead(200, {
        "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });

  // -------------------------------------------------------------- WebSocket
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://localhost");
    const given = url.searchParams.get("token") ?? "";
    const ok =
      url.pathname === "/ws" &&
      given.length === token.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
    if (!ok) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  const broadcast = (event, data) => {
    const msg = JSON.stringify({ type: "event", event, data });
    for (const ws of wss.clients) if (ws.readyState === 1) ws.send(msg);
  };
  for (const ev of [
    "status",
    "update",
    "sessionMeta",
    "busy",
    "permission",
    "permissionResolved",
    "elicitation",
    "elicitationResolved",
    "btw",
    "rateLimit",
  ]) {
    bridge.on(ev, (data) => broadcast(ev, data));
  }
  bridge.on("agentLog", (text) => {
    // Forward only lines that look like problems; the adapter is chatty.
    if (/error|fail|unauthori|login/i.test(text)) broadcast("agentLog", text);
  });

  let sessionsCache = { at: 0, list: [] };
  const allSessions = async (fresh = false) => {
    if (fresh || Date.now() - sessionsCache.at > 10000) {
      sessionsCache = { at: Date.now(), list: await bridge.listSessions() };
    }
    return sessionsCache.list;
  };

  const assertDir = (p) => {
    const abs = path.resolve(expandHome(String(p ?? "")));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`Not a folder: ${p}`);
    }
    return abs;
  };

  const handlers = {
    hello: async () => ({
      status: bridge.status(),
      openSessions: bridge.openSessions(),
      lastFolder: store.lastFolder,
      home: os.homedir(),
      platform: process.platform,
    }),
    "folders.suggest": async () =>
      suggestFolders({
        recents: store.recentFolders,
        sessions: await allSessions().catch(() => []),
      }),
    "folders.browse": async ({ path: p }) => browse(p),
    "folders.select": async ({ path: p }) => {
      const abs = assertDir(p);
      store.touchFolder(abs);
      return { path: abs };
    },
    "files.search": async ({ cwd, query }) => searchFiles(assertDir(cwd), query),
    "sessions.list": async ({ cwd } = {}) => {
      const list = await allSessions(true);
      return cwd ? list.filter((s) => s.cwd === cwd) : list;
    },
    "session.new": async ({ cwd, like }) => {
      const abs = assertDir(cwd);
      store.touchFolder(abs);
      sessionsCache.at = 0;
      return bridge.newSession(abs, { like });
    },
    "session.fork": async ({ sessionId, cursorId }) => {
      sessionsCache.at = 0;
      return bridge.forkSession(sessionId, { cursorId });
    },
    "session.steer": async ({ sessionId, blocks }) => {
      await bridge.steer(sessionId, blocks);
      return { accepted: true };
    },
    "session.btw": async ({ sessionId, question }) => {
      const btwId = crypto.randomUUID();
      // Streams back as "btw" events; reply at once with the id.
      bridge.sideQuestion(sessionId, question, btwId);
      return { btwId };
    },
    "session.load": async ({ sessionId, cwd }) => bridge.loadSession(sessionId, assertDir(cwd)),
    "session.prompt": async ({ sessionId, blocks }) => {
      // Don't hold the RPC open for the whole turn: reply now, report the end
      // of the turn as an event.
      bridge
        .prompt(sessionId, blocks)
        .then((res) => broadcast("turnEnd", { sessionId, stopReason: res.stopReason }))
        .catch((err) => broadcast("turnEnd", { sessionId, error: errMessage(err) }))
        .finally(() => (sessionsCache.at = 0));
      return { accepted: true };
    },
    "session.cancel": async ({ sessionId }) => bridge.cancel(sessionId),
    "session.setMode": async ({ sessionId, modeId }) => bridge.setMode(sessionId, modeId),
    "session.setConfig": async ({ sessionId, configId, value }) =>
      bridge.setConfigOption(sessionId, configId, value),
    "session.close": async ({ sessionId }) => bridge.closeSession(sessionId),
    "permission.respond": async ({ id, optionId }) => bridge.resolvePermission(id, optionId ?? null),
    "elicitation.respond": async ({ id, action, content }) =>
      bridge.resolveElicitation(id, action === "accept" ? { action, content: content ?? {} } : { action }),
  };

  wss.on("connection", (ws) => {
    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const { id, method, params } = msg;
      const handler = handlers[method];
      try {
        if (!handler) throw new Error(`Unknown method ${method}`);
        const result = await handler(params ?? {});
        ws.send(JSON.stringify({ type: "response", id, result: result ?? null }));
      } catch (err) {
        ws.send(JSON.stringify({ type: "response", id, error: errMessage(err) }));
      }
    });
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const actualPort = server.address().port;
  const url = `http://${host}:${actualPort}/?token=${token}`;
  log.info?.(`[server] listening on ${url}`);

  return {
    url,
    port: actualPort,
    token,
    bridge,
    close: async () => {
      bridge.stop();
      wss.close();
      await new Promise((r) => server.close(r));
    },
  };
}

function errMessage(err) {
  if (!err) return "Unknown error";
  if (typeof err === "string") return err;
  const data = err.data?.details ?? err.data?.message;
  return [err.message, data].filter(Boolean).join(": ");
}
