// Synthetic IBM Bob 2.1 ACP agent. T3_BOB_MOCK_SAVED_MODE: the mode a resume or load reports.
// T3_BOB_MOCK_DATABASE: each prompt saves the task's context size. T3_BOB_MOCK_FAIL_FIRST_PROMPT:
// the first prompt fails like Bob, with this text as `data.details`. T3_BOB_MOCK_SUBAGENTS: each
// prompt runs two parallel subagents, with frames shaped like Bob 2.1.0's.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";

const sessionId = "bob-mode-session";
const logPath = process.env.T3_BOB_MOCK_EVENT_LOG;
const modes = [
  { id: "agent", name: "Agent" },
  { id: "plan", name: "Plan" },
  { id: "ask", name: "Ask" },
];
let currentModeId = "agent";
let prompts = 0;

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const log = (event) => {
  if (logPath) NodeFS.appendFileSync(logPath, `${JSON.stringify(event)}\n`);
};
const modeState = () => ({ modes: { currentModeId, availableModes: modes } });

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  switch (request.method) {
    case "initialize":
      write({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "bob", version: "mock" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
          ...(process.env.T3_BOB_MOCK_SIGN_IN ? { authMethods: [{ id: "sso", name: "SSO" }] } : {}),
        },
      });
      break;
    // T3_BOB_MOCK_SIGN_IN offers this: Bob opens a link and waits on a loopback port for its redirect.
    case "authenticate": {
      const listener = NodeHttp.createServer((_redirect, response) => {
        response.end();
        listener.close();
        write({ jsonrpc: "2.0", id: request.id, result: {} });
      });
      listener.listen(0, "127.0.0.1", () => {
        const callback = `http://127.0.0.1:${listener.address().port}/bob-callback`;
        const link = `https://login.example.test/login?callback_uri=${encodeURIComponent(callback)}`;
        // Bob 2.1 on Linux gives the link only to `xdg-open`. Windows cannot run T3's stand-in,
        // so there the link goes to stderr, as Bob logs it elsewhere.
        NodeChildProcess.spawn("xdg-open", [link], { stdio: "ignore" }).on("error", () =>
          process.stderr.write(`[info] Open ${link}\n`),
        );
      });
      break;
    }
    case "session/new":
      log({ event: "session/new" });
      write({ jsonrpc: "2.0", id: request.id, result: { sessionId, ...modeState() } });
      break;
    case "session/load":
    case "session/resume":
      log({ event: request.method });
      currentModeId = process.env.T3_BOB_MOCK_SAVED_MODE ?? "agent";
      write({ jsonrpc: "2.0", id: request.id, result: { sessionId, ...modeState() } });
      break;
    case "session/set_mode":
      log({ event: "session/set_mode", modeId: request.params?.modeId });
      if (!modes.some((mode) => mode.id === request.params?.modeId)) {
        write({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Unknown mode" } });
        break;
      }
      currentModeId = request.params.modeId;
      write({ jsonrpc: "2.0", id: request.id, result: {} });
      break;
    case "session/prompt":
      log({ event: "prompt", mode: currentModeId });
      prompts += 1;
      if (prompts === 1 && process.env.T3_BOB_MOCK_FAIL_FIRST_PROMPT) {
        write({
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: -32603,
            message: "Internal error",
            data: { details: process.env.T3_BOB_MOCK_FAIL_FIRST_PROMPT },
          },
        });
        break;
      }
      if (process.env.T3_BOB_MOCK_SUBAGENTS) {
        const update = (toolCallId, fields, sessionUpdate = "tool_call_update") =>
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate, toolCallId, ...fields } },
          });
        const files = ["b.txt", "missing.txt"];
        for (const file of files) {
          const description = `Read ${file}`;
          update(
            file,
            {
              title: `Running subagent: ${description}`,
              kind: "other",
              rawInput: { name: "explore", description },
              locations: [],
              status: "pending",
            },
            "tool_call",
          );
        }
        for (const file of files) update(file, { status: "in_progress" });
        for (const file of files) {
          const result = `<task_result>\nAbout ${file}\n</task_result>`;
          update(file, {
            rawOutput: { result },
            content: [{ type: "content", content: { type: "text", text: result } }],
            status: "completed",
          });
        }
      }
      if (process.env.T3_BOB_MOCK_DATABASE) {
        const database = new NodeSqlite.DatabaseSync(process.env.T3_BOB_MOCK_DATABASE);
        database
          .prepare("UPDATE tasks SET costs = ? WHERE id = ?")
          .run(JSON.stringify({ cost: prompts / 100, contextTokens: prompts * 4_000 }), sessionId);
        database.close();
      }
      write({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
      break;
    default:
      write({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: "Method not found" },
      });
      break;
  }
}
