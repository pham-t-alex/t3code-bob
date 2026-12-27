import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AcpAdapterSubagentUpdate } from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";

const SUBAGENT_INPUT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "fork_context",
  "resume_id",
]);
const decodeSubagentInput = Schema.decodeUnknownOption(
  Schema.Struct({ name: Schema.String, description: Schema.String }),
);
const decodeToolResult = Schema.decodeUnknownOption(Schema.Struct({ result: Schema.String }));
const TASK_RESULT = /^\s*<task_result>\n?([\s\S]*?)\n?<\/task_result>\s*$/u;

/**
 * Bob 2.1 sends a subagent as one tool call and none of its inner work. ACP carries no tool
 * name, so the call is known by its arguments and by a title that ends with the task
 * ("Running subagent: <task>" in English).
 */
export function extractBobSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterSubagentUpdate | undefined {
  const input = Option.getOrUndefined(decodeSubagentInput(tool.data.rawInput));
  const task = input?.description.trim();
  if (tool.kind !== "other" || input === undefined || !task) return undefined;
  if (!Object.keys(tool.data.rawInput as object).every((key) => SUBAGENT_INPUT_KEYS.has(key))) {
    return undefined;
  }
  const title = tool.title?.trim();
  if (title === undefined || title === task || !title.endsWith(task)) return undefined;
  const status =
    tool.status === "failed" || tool.status === "completed" ? tool.status : ("running" as const);
  const output = Option.getOrUndefined(decodeToolResult(tool.data.rawOutput))?.result;
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt: task,
    title: input.name.trim() || null,
    model: null,
    status,
    result:
      status === "running" || output === undefined
        ? null
        : (TASK_RESULT.exec(output)?.[1] ?? output),
  };
}
