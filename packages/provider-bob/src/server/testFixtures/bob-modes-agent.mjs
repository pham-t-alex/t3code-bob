// Synthetic IBM Bob 2.1 ACP agent with modes `agent`, `plan` and `ask`; a resume or load reports
// the saved mode (T3_BOB_MOCK_SAVED_MODE). T3_BOB_MOCK_DATABASE: each prompt saves the task's
// context size. T3_BOB_MOCK_FAIL_FIRST_PROMPT: the first prompt fails like Bob, with this text
// as `data.details`.
import * as NodeFS from "node:fs";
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
        },
      });
      break;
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
