# Claude ACP Desktop (POC)

A desktop app that drives the **local Claude Code** through the
[Agent Client Protocol (ACP)](https://agentclientprotocol.com):

```
┌──────────── Electron ────────────┐
│ BrowserWindow (webview UI)       │
│   web/app.js ── WebSocket ──┐    │
│                             ▼    │
│ Node server (server/)            │      stdio, ndjson JSON-RPC
│   HTTP + WS  ──► AcpBridge  ─────┼──────────────────────────► claude-agent-acp
└──────────────────────────────────┘                             (Claude Agent SDK →
                                                                  local Claude Code)
```

- **electron/** starts the server in the main process, opens a window on it, and
  exposes the native folder picker through a sandboxed preload.
- **server/acp-bridge.js** spawns one `claude-agent-acp` process (from
  [`@agentclientprotocol/claude-agent-acp`](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp))
  and multiplexes every session over it with the official
  [`@agentclientprotocol/sdk`](https://www.npmjs.com/package/@agentclientprotocol/sdk).
  It caches each open session's transcript, modes, config options and slash
  commands, and routes permission requests to the UI. If the agent process
  dies, the bridge restarts it and the UI re-opens the active session.
- **server/index.js** serves the UI and a small RPC/event protocol over a
  WebSocket. It listens on `127.0.0.1` only and requires a random token
  generated at each launch: browsers don't apply CORS to WebSockets, so without
  the token any web page could drive Claude Code on your machine.
- **web/** is a dependency-free UI: no build step, with marked and DOMPurify
  for markdown.

## Features

| | |
|---|---|
| **Folders** | Pick the working folder with the native dialog, a typed path (`~` works), or suggestions: folders you opened recently, folders you've used with Claude Code (ranked by number of sessions, read from Claude Code's own session store via `session/list`), and git repos under `~/projects`, `~/code`, `~/dev`, `~/src`, `~/repos`, `~/workspace`, `~/Developer`, `~/Documents/GitHub`, and similar folders. |
| **Sessions** | Create new sessions (`session/new`). List existing sessions for the folder, or for every folder (`session/list`, including ones started from the `claude` CLI). Open one to replay its history (`session/load`) and continue it. Switch between open sessions without reloading. Filter by title. |
| **Chat** | Streaming markdown replies, collapsible thinking, tool-call cards (status, command or file, output, inline diffs for edits), plan/todo lists, notices, context usage and cost. |
| **Commands & skills** | Type `/` for the agent's live command list (`available_commands_update`): built-ins such as `/compact`, `/context`, `/init` and `/mcp`, your custom commands, and installed skills and plugins. Claude Code runs them on the agent side. |
| **@-mentions** | Type `@` to fuzzy-search the folder's files (`git ls-files`, falling back to a directory walk). Each mention is sent as an ACP `resource_link`. |
| **Images** | Paste or drop images into the composer. |
| **Permissions** | Tool permission requests appear inline with Claude Code's own options (Yes / Yes, always… / No). |
| **Session settings** | Permission mode (Manual / Accept edits / Plan / Auto / Bypass), model, effort, fast mode: whatever config options the agent publishes. |
| **Control** | Stop (Esc) cancels the turn. You can send messages while Claude is working; the agent queues them. `Ctrl/Cmd+N` starts a new session, `Ctrl/Cmd+O` opens the folder picker. |

## Running

Requirements: Node 20+ (22 recommended) and a Claude Code login on the machine.
If `claude` works in your terminal, this app works too: the agent uses the same
`~/.claude` credentials, settings, skills, plugins and MCP config.

```bash
npm install
```

```bash
npm start            # Electron app
```

Without Electron (opens in any browser, with an in-app folder browser instead of the native dialog):

```bash
npm run server       # prints http://127.0.0.1:4317/?token=…
```

End-to-end smoke test against real Claude Code. It creates a temp git repo,
starts a session, runs `/context`, approves a Write permission, lists the
session, then loads it in a fresh agent and continues it:

```bash
npm run smoke
```

### Configuration

| Env var | Effect |
|---|---|
| `CLAUDE_ACP_COMMAND` | Run a different ACP agent command, e.g. `npx -y @agentclientprotocol/claude-agent-acp@latest` |
| `CLAUDE_CODE_EXECUTABLE` | Passed through to the adapter: use your installed `claude` binary (≥ 2.1.328) instead of the copy bundled with the Agent SDK |
| `PORT`, `TOKEN` | Standalone server only |

App state (recent folders) is stored in Electron's `userData` folder, or in
`~/.claude-acp-desktop` for the standalone server. Sessions themselves are
Claude Code's own and stay in `~/.claude/projects`.

## WebSocket protocol (UI ⇄ server)

Requests are `{id, method, params}` and get back `{type:"response", id, result|error}`.
Events are `{type:"event", event, data}`.

| Method | Purpose |
|---|---|
| `hello` | agent status, sessions already open, last folder |
| `folders.suggest` / `folders.browse` / `folders.select` | folder picking |
| `files.search` | @-mention completion |
| `sessions.list {cwd?}` | stored sessions |
| `session.new {cwd}` / `session.load {sessionId, cwd}` | returns a snapshot: meta + transcript |
| `session.prompt {sessionId, blocks}` | ACP content blocks; returns at once, the turn's end comes as a `turnEnd` event |
| `session.cancel` / `session.setMode` / `session.setConfig` / `session.close` | |
| `permission.respond {id, optionId}` | |

Events: `status`, `update` (raw ACP `session/update`), `sessionMeta`, `busy`,
`turnEnd`, `permission`, `permissionResolved`, `agentLog`.

## POC limitations / next steps

- The agent uses its own file and shell tools. The client doesn't implement ACP
  `fs/*` or `terminal/*`, so edits go straight to disk; there's no review-before-write buffer.
- Subagent transcripts, elicitation forms, and MCP-over-ACP aren't rendered or wired.
- Authentication: if Claude Code isn't logged in, the UI shows a banner telling
  you to run `claude` once in a terminal. ACP `authenticate` isn't implemented.
- No packaging (`electron-builder`) yet. On Linux as root, Electron needs `--no-sandbox`.
