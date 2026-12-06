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
| **Commands & skills** | Type `/` for the agent's live command list (`available_commands_update`): built-ins such as `/compact`, `/context`, `/init`, `/loop`, `/usage` and `/mcp`, your custom commands, and installed skills and plugins. Claude Code runs them on the agent side. Enter on a command typed in full runs it. |
| **`/model`** | `/model` opens a model picker in the composer; `/model sonnet` switches at once. Both set the session's model config option. |
| **`/btw`** | `/btw <question>` asks a side question: the session is forked (`session/fork`), the question goes to the fork with an instruction not to use tools, and the answer appears in a floating card. The fork is then closed and deleted, so the conversation itself is unchanged. Tool requests from the fork are refused. |
| **`/clear`** | Claude Code doesn't serve `/clear` to ACP clients, so the app starts a new session in the same folder with the same model, mode and other options, and switches to it. The old session stays in the sidebar. |
| **`/mcp`** | The adapter answers `/mcp` with a status list. The app adds a row per server with **Reconnect**, **Enable** and **Disable** buttons (which run `/mcp reconnect\|enable\|disable <server>`), plus **Reconnect all failing**. The header's **MCP** button runs `/mcp`. |
| **`/compact`** | A context bar in the header (used / window, with cost) and a **Compact** button. Compactions show as a divider in the transcript (`compaction_update`), with Claude's summary expandable. |
| **`/usage`** | Claude Code attaches the plan's usage limits to its usage updates (`_meta["_claude/rateLimit"]`). The header shows the window closest to its limit (for example `5h limit 83%`), turning amber near the limit and red when it's reached, with reset times on hover. Clicking it runs `/usage`. |
| **`/loop`** | `/loop` runs on the agent. The app watches for its `ScheduleWakeup` / `CronCreate` / `CronDelete` tool calls and shows a **Loop** chip with the next wakeup time; ■ asks Claude to stop the loop. Wakeups only fire while the app (and its agent process) is running. |
| **Subagents** | Output of a subagent (updates whose `_meta.claudeCode.parentToolUseId` names the Agent tool call) renders inside that call's card: its task, its own tool calls and messages, and its result. The card's summary shows the step count and the latest step while it runs. |
| **Questions** | The client declares form elicitation support, which turns on Claude's `AskUserQuestion` tool. Its questions (`elicitation/create`) render as a form: single and multiple choice with descriptions, option previews, and an "Other" text box per question. **Submit**, **Skip** (Claude carries on without answers) or **Cancel**. MCP servers' own form elicitations use the same card. |
| **Edit from here** | Hover a message you sent and click **✎ Edit**: the session is forked right before that message (`session/fork` at the `cursor_update` the agent announced for it), the fork opens, and the message is put back in the composer. The original session is unchanged. On the first message it starts a new session with the same settings instead. |
| **Queue or steer** | A message sent while Claude is working either waits in a queue above the composer (edit, remove, or **Steer now**) and is sent when the turn ends, or with *While working: Steer into the turn* joins the running turn through Claude Code's `_session/steering`. Slash commands always queue. |
| **@-mentions** | Type `@` to fuzzy-search the folder's files (`git ls-files`, falling back to a directory walk). Each mention is sent as an ACP `resource_link`. |
| **Images** | Paste or drop images into the composer. |
| **Permissions** | Tool permission requests appear inline with Claude Code's own options (Yes / Yes, always… / No). |
| **Session settings** | Permission mode (Manual / Accept edits / Plan / Auto / Bypass), model, effort, fast mode: whatever config options the agent publishes. |
| **Control** | Stop (Esc) cancels the turn. `Ctrl/Cmd+N` starts a new session, `Ctrl/Cmd+O` opens the folder picker. |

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

To work on the UI without a Claude Code login, run the server against the mock
agent in `scripts/mock-agent.mjs`. It sends the same message shapes as the real
adapter; prompts starting with `ask`, `agent`, `loop` or `slow`, and `/mcp` and
`/compact`, show each feature:

```bash
CLAUDE_ACP_COMMAND="node scripts/mock-agent.mjs" npm run server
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
| `session.new {cwd, like?}` / `session.load {sessionId, cwd}` | returns a snapshot: meta + transcript. `like` copies an open session's mode and options (/clear) |
| `session.fork {sessionId, cursorId?}` | fork (before a message's cursor, or whole) and load the fork; returns its snapshot |
| `session.steer {sessionId, blocks}` | add a message to the running turn (`_session/steering`) |
| `session.btw {sessionId, question}` | side question in a throwaway fork; the answer streams as `btw` events |
| `session.prompt {sessionId, blocks}` | ACP content blocks; returns at once, the turn's end comes as a `turnEnd` event |
| `session.cancel` / `session.setMode` / `session.setConfig` / `session.close` | |
| `permission.respond {id, optionId}` | |
| `elicitation.respond {id, action, content?}` | answer a question form: `accept` (with content), `decline` or `cancel` |

Events: `status`, `update` (raw ACP `session/update`), `sessionMeta`, `busy`,
`turnEnd`, `permission`, `permissionResolved`, `elicitation`,
`elicitationResolved`, `btw`, `rateLimit`, `agentLog`.

The client declares these capabilities in `initialize`: `elicitation.form`
(turns on AskUserQuestion), `session.cursors` (fork points for Edit from here),
`session.compaction` and `session.notices` (structured updates instead of plain
text). Incoming messages aren't schema-validated, so newer update kinds and
`_meta` reach the UI as sent.

## POC limitations / next steps

- The agent uses its own file and shell tools. The client doesn't implement ACP
  `fs/*` or `terminal/*`, so edits go straight to disk; there's no review-before-write buffer.
- MCP-over-ACP and URL-mode elicitations (MCP OAuth sign-in) aren't wired.
- Subagents use the adapter's default form (updates on the parent session).
  The newer protocol, with a child session per subagent, isn't used.
- Edit from here forks instead of rewinding in place: the adapter's
  `_session/rewind` is only offered to JetBrains' client.
- `/status` and `/skills` have no app UI. If Claude Code hides a built-in
  command from ACP clients (one that needs a terminal), it doesn't appear in
  the `/` list.
- The message queue lives in the window: closing the window drops it.
- Authentication: if Claude Code isn't logged in, the UI shows a banner telling
  you to run `claude` once in a terminal. ACP `authenticate` isn't implemented.
- No packaging (`electron-builder`) yet. On Linux as root, Electron needs `--no-sandbox`.
