// AcpBridge: owns one Claude Code ACP agent process (claude-agent-acp) and
// multiplexes every session the UI opens over that single connection.
//
// It keeps a per-session cache (transcript of session/update notifications,
// modes, config options, slash commands) so the webview can switch between
// open sessions, or reload, without re-replaying history from disk.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";

const require = createRequire(import.meta.url);

/** Resolve how to launch the ACP adapter. Override with CLAUDE_ACP_COMMAND. */
function adapterCommand() {
  if (process.env.CLAUDE_ACP_COMMAND) {
    const [cmd, ...args] = process.env.CLAUDE_ACP_COMMAND.split(" ").filter(Boolean);
    return { cmd, args, env: {} };
  }
  const pkg = require.resolve("@agentclientprotocol/claude-agent-acp/package.json");
  const entry = path.join(path.dirname(pkg), "dist", "index.js");
  // Inside Electron, process.execPath is the Electron binary: ELECTRON_RUN_AS_NODE
  // makes it behave as plain Node, so no separate Node install is needed.
  const env = process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
  return { cmd: process.execPath, args: [entry], env };
}

export class AcpBridge extends EventEmitter {
  constructor({ log = console } = {}) {
    super();
    this.log = log;
    this.child = null;
    this.conn = null;
    this.agentInfo = null;
    this.capabilities = null;
    /** @type {Map<string, SessionState>} */
    this.sessions = new Map();
    /** @type {Map<string, {sessionId:string, resolve:Function, params:any}>} */
    this.pendingPermissions = new Map();
    this.permSeq = 0;
    this.starting = null;
    this.stopped = false;
  }

  get ready() {
    return Boolean(this.conn);
  }

  async start() {
    if (this.conn) return;
    if (this.starting) return this.starting;
    this.starting = this.#spawn().finally(() => (this.starting = null));
    return this.starting;
  }

  async #spawn() {
    const { cmd, args, env } = adapterCommand();
    this.log.info?.(`[acp] spawning ${cmd} ${args.join(" ")}`);
    const child = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    this.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => this.emit("agentLog", d));
    child.on("exit", (code, signal) => {
      this.log.warn?.(`[acp] agent exited code=${code} signal=${signal}`);
      this.conn = null;
      this.child = null;
      for (const s of this.sessions.values()) s.busy = false;
      for (const [id, p] of this.pendingPermissions) {
        p.resolve({ outcome: { outcome: "cancelled" } });
        this.pendingPermissions.delete(id);
      }
      // Sessions live on disk in Claude Code, but the agent process that had
      // them loaded is gone; the UI must re-open (session/load) them.
      this.sessions.clear();
      this.emit("status", this.status());
      if (!this.stopped) setTimeout(() => this.start().catch(() => {}), 1000);
    });

    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    const app = client({ name: "claude-acp-desktop" })
      .onNotification(methods.client.session.update, ({ params }) => this.#onUpdate(params))
      .onRequest(methods.client.session.requestPermission, ({ params }) =>
        this.#onPermission(params),
      );
    const conn = app.connect(stream);

    const init = await conn.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "claude-acp-desktop", version: "0.1.0" },
      // The agent uses its own built-in file and shell tools; we don't proxy
      // fs/terminal through the client in this POC.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    this.conn = conn;
    this.agentInfo = init.agentInfo ?? null;
    this.capabilities = init.agentCapabilities ?? null;
    this.authMethods = init.authMethods ?? [];
    this.emit("status", this.status());
  }

  stop() {
    this.stopped = true;
    this.child?.kill();
  }

  status() {
    return {
      ready: this.ready,
      agentInfo: this.agentInfo,
      canLoad: Boolean(this.capabilities?.loadSession),
      authMethods: this.authMethods ?? [],
    };
  }

  async #agent() {
    await this.start();
    return this.conn.agent;
  }

  // ---------------------------------------------------------------- sessions

  /** All stored Claude Code sessions (optionally for one folder), newest first. */
  async listSessions(cwd) {
    const agent = await this.#agent();
    const out = [];
    let cursor = null;
    for (let page = 0; page < 20; page++) {
      const res = await agent.request(methods.agent.session.list, {
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
      });
      out.push(...(res.sessions ?? []));
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    out.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
    return out;
  }

  async newSession(cwd) {
    const agent = await this.#agent();
    const res = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    const s = this.#ensure(res.sessionId, cwd);
    s.modes = res.modes ?? null;
    s.configOptions = res.configOptions ?? [];
    s.loaded = true;
    return this.snapshot(res.sessionId);
  }

  /**
   * Open a stored session. If this agent process already has it loaded we
   * just return the cached snapshot; otherwise session/load replays history
   * as session/update notifications, which land in the transcript.
   */
  async loadSession(sessionId, cwd) {
    const existing = this.sessions.get(sessionId);
    if (existing?.loaded) return this.snapshot(sessionId);
    const agent = await this.#agent();
    const s = this.#ensure(sessionId, cwd);
    s.transcript = [];
    s.replaying = true;
    try {
      const res = await agent.request(methods.agent.session.load, {
        sessionId,
        cwd,
        mcpServers: [],
      });
      s.modes = res?.modes ?? s.modes;
      s.configOptions = res?.configOptions ?? s.configOptions;
      s.loaded = true;
    } catch (err) {
      this.sessions.delete(sessionId);
      throw err;
    } finally {
      s.replaying = false;
    }
    return this.snapshot(sessionId);
  }

  async closeSession(sessionId) {
    const agent = await this.#agent();
    try {
      await agent.request(methods.agent.session.close, { sessionId });
    } finally {
      this.sessions.delete(sessionId);
    }
  }

  /**
   * Send a prompt turn. Slash commands and skills are just text that starts
   * with "/": Claude Code handles them on the agent side.
   */
  async prompt(sessionId, blocks) {
    const agent = await this.#agent();
    const s = this.#require(sessionId);
    // ACP v1 does not echo a live prompt back, so record it ourselves.
    for (const content of blocks) {
      this.#record(s, { sessionUpdate: "user_message_chunk", content, _local: true });
    }
    s.busy = true;
    this.emit("busy", { sessionId, busy: true });
    try {
      const res = await agent.request(methods.agent.session.prompt, { sessionId, prompt: blocks });
      return res;
    } finally {
      s.busy = false;
      this.emit("busy", { sessionId, busy: false });
    }
  }

  async cancel(sessionId) {
    const agent = await this.#agent();
    for (const [id, p] of this.pendingPermissions) {
      if (p.sessionId === sessionId) this.resolvePermission(id, null);
    }
    await agent.notify(methods.agent.session.cancel, { sessionId });
  }

  async setMode(sessionId, modeId) {
    const agent = await this.#agent();
    await agent.request(methods.agent.session.setMode, { sessionId, modeId });
    const s = this.#require(sessionId);
    if (s.modes) s.modes.currentModeId = modeId;
    this.emit("sessionMeta", this.meta(sessionId));
  }

  async setConfigOption(sessionId, configId, value) {
    const agent = await this.#agent();
    const res = await agent.request(methods.agent.session.setConfigOption, {
      sessionId,
      configId,
      value,
    });
    const s = this.#require(sessionId);
    if (res?.configOptions) s.configOptions = res.configOptions;
    this.emit("sessionMeta", this.meta(sessionId));
  }

  // ----------------------------------------------------------- permissions

  #onPermission(params) {
    return new Promise((resolve) => {
      const id = `perm-${++this.permSeq}`;
      this.pendingPermissions.set(id, { sessionId: params.sessionId, resolve, params });
      this.emit("permission", { id, ...params });
    });
  }

  /** optionId null => cancelled. */
  resolvePermission(id, optionId) {
    const p = this.pendingPermissions.get(id);
    if (!p) return false;
    this.pendingPermissions.delete(id);
    p.resolve(
      optionId
        ? { outcome: { outcome: "selected", optionId } }
        : { outcome: { outcome: "cancelled" } },
    );
    this.emit("permissionResolved", { id, sessionId: p.sessionId, optionId });
    return true;
  }

  pendingPermissionsFor(sessionId) {
    return [...this.pendingPermissions]
      .filter(([, p]) => p.sessionId === sessionId)
      .map(([id, p]) => ({ id, ...p.params }));
  }

  // ---------------------------------------------------------------- state

  #ensure(sessionId, cwd) {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        sessionId,
        cwd,
        title: null,
        modes: null,
        configOptions: [],
        commands: [],
        usage: null,
        transcript: [],
        busy: false,
        loaded: false,
        replaying: false,
      };
      this.sessions.set(sessionId, s);
    }
    if (cwd) s.cwd = cwd;
    return s;
  }

  #require(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Session ${sessionId} is not open; load it first`);
    return s;
  }

  #record(s, update) {
    s.transcript.push(update);
    this.emit("update", { sessionId: s.sessionId, update, replay: s.replaying });
  }

  #onUpdate({ sessionId, update }) {
    const s = this.#ensure(sessionId);
    switch (update.sessionUpdate) {
      case "available_commands_update":
        s.commands = update.availableCommands ?? [];
        this.emit("sessionMeta", this.meta(sessionId));
        return;
      case "current_mode_update":
        if (s.modes) s.modes.currentModeId = update.currentModeId;
        this.emit("sessionMeta", this.meta(sessionId));
        return;
      case "config_option_update":
        s.configOptions = update.configOptions ?? s.configOptions;
        this.emit("sessionMeta", this.meta(sessionId));
        return;
      case "session_info_update":
        if (update.title !== undefined) s.title = update.title;
        this.emit("sessionMeta", this.meta(sessionId));
        return;
      case "usage_update":
        s.usage = { used: update.used, size: update.size, cost: update.cost ?? s.usage?.cost };
        this.emit("sessionMeta", this.meta(sessionId));
        return;
      default:
        this.#record(s, update);
    }
  }

  meta(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return {
      sessionId,
      cwd: s.cwd,
      title: s.title,
      modes: s.modes,
      configOptions: s.configOptions,
      commands: s.commands,
      usage: s.usage,
      busy: s.busy,
    };
  }

  snapshot(sessionId) {
    const s = this.#require(sessionId);
    return {
      ...this.meta(sessionId),
      transcript: s.transcript,
      permissions: this.pendingPermissionsFor(sessionId),
    };
  }

  openSessions() {
    return [...this.sessions.values()].filter((s) => s.loaded).map((s) => this.meta(s.sessionId));
  }
}
