// A fake ACP agent for working on the UI without a Claude Code login. It sends
// the same message shapes claude-agent-acp does. Prompts that start with
// "ask", "agent", "loop" or "slow", and /mcp and /compact, show each feature.
//
//   CLAUDE_ACP_COMMAND="node scripts/mock-agent.mjs" npm run server
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream } from "@agentclientprotocol/sdk/unstable";

const raw = (p) => p;
const sessions = new Map(); // id -> { cwd, history: [update], model }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const modelOpt = (cur) => ({
  id: "model", name: "Model", category: "model", type: "select", currentValue: cur,
  options: [{ value: "default", name: "Default (Opus)" }, { value: "sonnet", name: "Sonnet" }, { value: "haiku", name: "Haiku" }],
});
const COMMANDS = ["compact", "context", "mcp", "loop", "usage", "init", "review"].map((name) => ({ name, description: `the ${name} command` }));

function mk(cwd, history = []) {
  const id = randomUUID();
  sessions.set(id, { cwd, history: [...history], model: "default" });
  return id;
}

const app = agent({ name: "mock" })
  .onRequest("initialize", raw, () => ({
    protocolVersion: 1,
    agentInfo: { name: "mock", title: "Mock Claude", version: "0.0.1" },
    agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, list: {}, close: {}, delete: {} } },
    authMethods: [],
    _meta: { steering: { supported: true } },
  }))
  .onRequest("session/new", raw, async ({ params, client }) => {
    const id = mk(params.cwd);
    setTimeout(() => send(client, id, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS }, false), 50);
    return { sessionId: id, configOptions: [modelOpt("default")] };
  })
  .onRequest("session/list", raw, () => ({
    sessions: [...sessions].map(([sessionId, s]) => ({ sessionId, cwd: s.cwd, title: s.title ?? "mock", updatedAt: new Date().toISOString() })),
  }))
  .onRequest("session/load", raw, async ({ params, client }) => {
    const s = sessions.get(params.sessionId);
    for (const u of s.history) await client.notify("session/update", { sessionId: params.sessionId, update: u });
    setTimeout(() => send(client, params.sessionId, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS }, false), 50);
    return { configOptions: [modelOpt(s.model)] };
  })
  .onRequest("session/fork", raw, async ({ params }) => {
    const s = sessions.get(params.sessionId);
    let history = s.history;
    if (params.cursorId) {
      const mid = params.cursorId.slice("before:".length);
      const at = history.findIndex((u) => u.sessionUpdate === "user_message_chunk" && u.messageId === mid);
      if (at < 0) throw new Error("no such cursor");
      history = history.slice(0, at);
    }
    const id = mk(params.cwd, history);
    sessions.get(id).fork = true;
    sessions.get(id).model = s.model;
    return { sessionId: id, configOptions: [modelOpt(s.model)] };
  })
  .onRequest("session/set_config_option", raw, ({ params }) => {
    sessions.get(params.sessionId).model = params.value;
    return { configOptions: [modelOpt(params.value)] };
  })
  .onRequest("session/close", raw, () => ({}))
  .onRequest("session/delete", raw, ({ params }) => (sessions.delete(params.sessionId), {}))
  .onRequest("_session/steering", raw, async ({ params, client }) => {
    const text = params.prompt.map((b) => b.text ?? "").join("");
    await send(client, params.sessionId, chunk(`\n\n(steered in: “${text}”)\n\n`));
    return {};
  })
  .onNotification("session/cancel", raw, () => {})
  .onRequest("session/prompt", raw, async ({ params, client }) => prompt(params, client));

const chunk = (text, extra = {}) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...extra });
async function send(client, sessionId, update, keep = true) {
  if (keep) sessions.get(sessionId)?.history.push(update);
  await client.notify("session/update", { sessionId, update });
}

async function prompt({ sessionId, prompt }, client) {
  const s = sessions.get(sessionId);
  const text = prompt.map((b) => b.text ?? "").join("").trim();
  const mid = randomUUID();
  const hadUser = s.history.some((u) => u.sessionUpdate === "user_message_chunk");
  // Like the adapter: store the user message, announce a cursor before it.
  s.history.push({ sessionUpdate: "user_message_chunk", messageId: mid, content: { type: "text", text } });
  if (hadUser && !text.startsWith("/")) {
    const cur = { sessionUpdate: "cursor_update", cursorId: `before:${mid}`, capabilities: { fork: {} }, anchor: { type: "agent_message", messageId: "x", position: "after" } };
    await send(client, sessionId, cur);
  }
  const rate = { "_claude/rateLimit": { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.83, resetsAt: Math.floor(Date.now() / 1000) + 7200 } };

  if (s.fork && text.includes("side question")) {
    await sleep(300);
    await send(client, sessionId, chunk("Side answer: the repo has **3** files."));
    return { stopReason: "end_turn" };
  }
  if (text === "/mcp") {
    await send(client, sessionId, chunk("**MCP servers:** 3 (1 failed, 1 connected, 1 disabled)\n\n**Failed**\n- `github`: connection refused\n\n**Connected**\n- `linear`: 12 tools\n\n**Disabled:** `slack`"));
  } else if (text.startsWith("/mcp ")) {
    await send(client, sessionId, chunk(`- Done: ${text}`));
  } else if (text === "/compact") {
    await send(client, sessionId, { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
    await sleep(400);
    await send(client, sessionId, { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed", summary: [{ type: "text", text: "We discussed **files**." }] });
  } else if (text.startsWith("ask")) {
    const res = await client.request("elicitation/create", {
      mode: "form", sessionId, toolCallId: "t-ask", message: "Please answer the following questions.",
      requestedSchema: { type: "object", properties: {
        question_0: { type: "string", title: "Database", description: "Which database should we use?", oneOf: [
          { const: "Postgres", title: "Postgres", description: "Relational", _meta: { "_claude/askUserQuestionOption": { preview: "CREATE TABLE users (...);" } } },
          { const: "SQLite", title: "SQLite", description: "File based" } ] },
        question_0_custom: { type: "string", title: "Other", description: "Type your own answer, or add a note (optional)." },
        question_1: { type: "array", title: "Features", description: "Which features?", items: { anyOf: [{ const: "Auth", title: "Auth" }, { const: "Search", title: "Search" }] } },
        question_1_custom: { type: "string", title: "Other", description: "Add your own (optional)." },
      } },
    });
    await send(client, sessionId, chunk(`Got: \`${JSON.stringify(res)}\``));
  } else if (text.startsWith("agent")) {
    const tid = "toolu_agent1";
    await send(client, sessionId, { sessionUpdate: "tool_call", toolCallId: tid, title: "Agent", kind: "think", status: "in_progress", rawInput: { subagent_type: "Explore", description: "Find config files", prompt: "Look for config files in the repo." }, _meta: { claudeCode: { toolName: "Agent" } } });
    const sub = { claudeCode: { parentToolUseId: tid } };
    await sleep(200);
    await send(client, sessionId, { sessionUpdate: "tool_call", toolCallId: "toolu_sub1", title: "Glob **/*.json", kind: "search", status: "completed", rawInput: { pattern: "**/*.json" }, _meta: { claudeCode: { toolName: "Glob", parentToolUseId: tid } } });
    await send(client, sessionId, { sessionUpdate: "tool_call", toolCallId: "toolu_sub2", title: "Read package.json", kind: "read", status: "completed", _meta: { claudeCode: { toolName: "Read", parentToolUseId: tid } } });
    await send(client, sessionId, chunk("Found `package.json` and `tsconfig.json`.", { _meta: sub, messageId: "sub-m1" }));
    await sleep(200);
    await send(client, sessionId, { sessionUpdate: "tool_call_update", toolCallId: tid, status: "completed", content: [{ type: "content", content: { type: "text", text: "Config files: **package.json**, tsconfig.json" } }] });
    await send(client, sessionId, chunk("The subagent found two config files."));
  } else if (text.startsWith("loop")) {
    await send(client, sessionId, { sessionUpdate: "tool_call", toolCallId: "toolu_w", title: "ScheduleWakeup", kind: "other", status: "completed", rawInput: { delaySeconds: 600, reason: "check CI", prompt: "/loop check" }, _meta: { claudeCode: { toolName: "ScheduleWakeup" } } });
    await send(client, sessionId, chunk("I'll check again in 10 minutes."));
  } else if (text.startsWith("Stop the active /loop")) {
    await send(client, sessionId, { sessionUpdate: "tool_call", toolCallId: "toolu_w2", title: "ScheduleWakeup", kind: "other", status: "completed", rawInput: { stop: true }, _meta: { claudeCode: { toolName: "ScheduleWakeup" } } });
    await send(client, sessionId, chunk("Loop stopped."));
  } else if (text.startsWith("slow")) {
    for (let i = 0; i < 6; i++) {
      await send(client, sessionId, chunk(`working ${i}… `));
      await sleep(500);
    }
  } else {
    await send(client, sessionId, chunk(`You said: ${text} (model ${s.model})`, { messageId: randomUUID() }));
  }
  await send(client, sessionId, { sessionUpdate: "usage_update", used: 52000, size: 200000, cost: { amount: 0.42, currency: "USD" }, _meta: rate }, false);
  return { stopReason: "end_turn" };
}

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
