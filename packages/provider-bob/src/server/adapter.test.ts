import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { BobSettings } from "../settings.ts";
import { BOB_RESUME_METHOD } from "./acpSupport.ts";
import { makeBobAcpAdapterFlavor } from "./adapter.ts";
import { BOB_MODE_OPTION_ID } from "./constants.ts";

const layerTest = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer(),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)));

const instanceId = ProviderInstanceId.make("bob");
const DEFAULT_BOB_SETTINGS = Schema.decodeSync(BobSettings)({});
const RUNTIME_MODE = "approval-required" as const;

const selection = (mode?: string): ModelSelection => ({
  instanceId,
  model: "default",
  ...(mode === undefined ? {} : { options: [{ id: BOB_MODE_OPTION_ID, value: mode }] }),
});

const FixtureEvent = Schema.Struct({
  event: Schema.Literals([
    "session/new",
    "session/load",
    "session/resume",
    "session/set_mode",
    "prompt",
  ]),
  modeId: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
});
const decodeFixtureEvent = Schema.decodeUnknownSync(Schema.fromJsonString(FixtureEvent));

/**
 * Opens a Bob session against the synthetic agent and runs one turn per picked
 * mode (`undefined` picks none). Returns what Bob saw, in wire order, and the
 * thread's context size after each turn.
 */
const runBobSession = (options: {
  readonly picks: ReadonlyArray<string | undefined>;
  readonly savedMode?: string;
  /** Gives the session a task row in `bob.db`, which each prompt updates. */
  readonly withTask?: boolean;
  /** The model context size saved with that task. */
  readonly contextWindow?: number;
  /** Each prompt runs two parallel subagents. */
  readonly withSubagents?: boolean;
  /** Bob's `data.details` for a failed first prompt. */
  readonly failFirstPrompt?: string;
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bob-modes-" });
    const logPath = path.join(directory, "events.ndjson");
    yield* fileSystem.writeFileString(logPath, "");
    const databasePath = path.join(directory, "bob.db");
    if (options.withTask === true) {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe("CREATE TABLE tasks (id TEXT PRIMARY KEY, costs TEXT, env TEXT)");
        yield* sql.unsafe(
          "INSERT INTO tasks (id, env) VALUES ('bob-mode-session', json_object('model', json_object('contextWindow', ?)))",
          [options.contextWindow ?? null],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
    }
    const signInsRequired = yield* Ref.make(0);
    const agentPath = yield* path.fromFileUrl(
      new URL("./testFixtures/bob-modes-agent.mjs", import.meta.url),
    );
    const adapter = yield* makeAcpAdapter({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: makeBobAcpAdapterFlavor({
        instanceId,
        settings: DEFAULT_BOB_SETTINGS,
        environment: {},
        signIn: {
          onSignInRequired: Ref.update(signInsRequired, (count) => count + 1),
          onSessionStarted: Effect.void,
        },
        databasePath,
        makeRuntime: (runtimeInput) =>
          Effect.gen(function* () {
            const context = yield* Layer.build(
              AcpSessionRuntime.layer({
                ...runtimeInput,
                resumeMethod: BOB_RESUME_METHOD,
                spawn: {
                  command: process.execPath,
                  args: [agentPath],
                  cwd: runtimeInput.cwd,
                  env: {
                    T3_BOB_MOCK_EVENT_LOG: logPath,
                    ...(options.withTask === true ? { T3_BOB_MOCK_DATABASE: databasePath } : {}),
                    ...(options.withSubagents === true ? { T3_BOB_MOCK_SUBAGENTS: "1" } : {}),
                    ...(options.failFirstPrompt === undefined
                      ? {}
                      : { T3_BOB_MOCK_FAIL_FIRST_PROMPT: options.failFirstPrompt }),
                    ...(options.savedMode === undefined
                      ? {}
                      : { T3_BOB_MOCK_SAVED_MODE: options.savedMode }),
                  },
                },
              }),
            );
            return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
              Effect.provide(context),
            );
          }),
      }),
    });
    const threadId = ThreadId.make("bob-modes-thread");
    const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      runtimeMode: RUNTIME_MODE,
      interactionMode: "default",
      cwd: directory,
    });
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("bob-modes-provider-session"),
      modelSelection: selection(options.picks[0]),
      runtimePolicy,
      ...(options.savedMode === undefined ? {} : { initialNativeThreadId: "bob-mode-session" }),
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: selection(options.picks[0]),
      runtimePolicy,
    });
    const now = yield* DateTime.now;
    const contextTokens: Array<readonly [used: number, max: number | undefined] | undefined> = [];
    const failures: Array<string> = [];
    const subagents = new Map<string, readonly [string, string, string | null]>();
    const turnFailures: Array<{ readonly message: string; readonly class: string } | null> = [];
    for (const [index, pick] of options.picks.entries()) {
      const ordinal = index + 1;
      const suffix = `${threadId}:${ordinal}`;
      const modelSelection = selection(pick);
      const started = yield* runtime
        .startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("bob-modes-project"),
            title: "Bob modes",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: RUNTIME_MODE,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make(`run:${suffix}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`attempt:${suffix}`),
          rootNodeId: NodeId.make(`node:${suffix}`),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`message:${suffix}`),
            text: "hello",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.exit);
      if (Exit.isFailure(started)) {
        failures.push(Cause.pretty(started.cause));
        continue;
      }
      contextTokens.push(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "subagent.updated") {
                const { id, prompt, status, result } = event.subagent;
                subagents.set(id, [prompt, status, result]);
              }
              if (event.type === "turn.terminal") {
                turnFailures.push(
                  event.failure
                    ? { message: event.failure.message, class: event.failure.class }
                    : null,
                );
              }
            }),
          ),
          Stream.runFold(
            (): readonly [number, number | undefined] | undefined => undefined,
            (tokens, event) => {
              if (event.type !== "provider_thread.updated") return tokens;
              const usage = event.providerThread.contextUsage;
              return usage == null ? undefined : ([usage.usedTokens, usage.maxTokens] as const);
            },
          ),
        ),
      );
    }
    const wire = (yield* fileSystem.readFileString(logPath))
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => decodeFixtureEvent(line));
    return {
      wire,
      contextTokens,
      failures,
      subagents: [...subagents.values()],
      turnFailures,
      signInsRequired: yield* Ref.get(signInsRequired),
    };
  }).pipe(Effect.scoped, Effect.provide(layerTest));

describe("Bob modes", () => {
  it.live("prompts in the picked mode, switching only when Bob is in another", () =>
    Effect.gen(function* () {
      const { wire } = yield* runBobSession({ picks: [undefined, "ask", "plan", undefined] });
      assert.deepEqual(wire, [
        { event: "session/new" },
        { event: "prompt", mode: "agent" },
        { event: "session/set_mode", modeId: "ask" },
        { event: "prompt", mode: "ask" },
        { event: "session/set_mode", modeId: "plan" },
        { event: "prompt", mode: "plan" },
        { event: "session/set_mode", modeId: "agent" },
        { event: "prompt", mode: "agent" },
      ]);
    }),
  );

  it.live("never prompts in another mode when Bob does not offer the picked one", () =>
    Effect.gen(function* () {
      const { wire, failures } = yield* runBobSession({
        picks: [undefined, "removed-custom-mode"],
      });
      assert.deepEqual(wire, [{ event: "session/new" }, { event: "prompt", mode: "agent" }]);
      assert.lengthOf(failures, 1);
      assert.include(failures[0], 'IBM Bob does not offer the mode "removed-custom-mode"');
      // On a session's first turn the refusal ends the open retries, which cannot fix it.
      const opened = yield* Effect.flip(runBobSession({ picks: ["removed-custom-mode"] }));
      assert.equal(opened._tag, "ProviderAdapterOpenSessionError");
      assert.equal("requiresSignIn" in opened && opened.requiresSignIn, true);
    }),
  );

  it.live("resumes a task Bob saved in another mode into the picked mode", () =>
    Effect.gen(function* () {
      assert.deepEqual((yield* runBobSession({ picks: [undefined], savedMode: "plan" })).wire, [
        { event: "session/resume" },
        { event: "session/set_mode", modeId: "agent" },
        { event: "prompt", mode: "agent" },
      ]);
      assert.deepEqual((yield* runBobSession({ picks: ["ask"], savedMode: "plan" })).wire, [
        { event: "session/resume" },
        { event: "session/set_mode", modeId: "ask" },
        { event: "prompt", mode: "ask" },
      ]);
    }),
  );
});

describe("Bob context usage", () => {
  it.live("shows the context size Bob saved for the task after each turn", () =>
    Effect.gen(function* () {
      const withTask = yield* runBobSession({ picks: [undefined, undefined], withTask: true });
      assert.deepEqual(withTask.contextTokens, [
        [4_000, 270_000],
        [8_000, 270_000],
      ]);
      const larger = yield* runBobSession({
        picks: [undefined],
        withTask: true,
        contextWindow: 400_000,
      });
      assert.deepEqual(larger.contextTokens, [[4_000, 400_000]]);
      // No database, as before Bob's first task: the row stays empty.
      const withoutTask = yield* runBobSession({ picks: [undefined] });
      assert.deepEqual(withoutTask.contextTokens, [undefined]);
    }),
  );
});

describe("Bob subagents", () => {
  it.live("shows each parallel subagent with its task and its own reply", () =>
    Effect.gen(function* () {
      const { subagents } = yield* runBobSession({ picks: [undefined], withSubagents: true });
      assert.deepEqual(subagents, [
        ["Read b.txt", "completed", "About b.txt"],
        ["Read missing.txt", "completed", "About missing.txt"],
      ]);
    }),
  );
});

describe("Bob prompt errors", () => {
  it.live("shows the cause Bob puts in its error details, and keeps the thread usable", () =>
    Effect.gen(function* () {
      const failed = (details: string) =>
        runBobSession({ picks: [undefined, undefined], failFirstPrompt: details });
      const budget = yield* failed(
        'BudgetExceededError: {"title":"Budget exceeded","description":"Your Bobcoin budget is used up."}',
      );
      assert.deepEqual(budget.failures, []);
      assert.deepEqual(budget.turnFailures, [
        { message: "Budget exceeded: Your Bobcoin budget is used up.", class: "usage_limit" },
        null,
      ]);
      assert.deepEqual(budget.wire, [
        { event: "session/new" },
        { event: "prompt", mode: "agent" },
        { event: "prompt", mode: "agent" },
      ]);
      assert.equal(budget.signInsRequired, 0);
      const signedOut = yield* failed('AuthError: {"title":"Session expired"}');
      assert.equal(signedOut.turnFailures[0]?.class, "permission_error");
      assert.include(signedOut.turnFailures[0]?.message, "Sign in again");
      assert.equal(signedOut.signInsRequired, 1);
      const unknown = yield* failed("Bob could not reach its model service.");
      assert.deepEqual(unknown.turnFailures[0], {
        message: "Bob could not reach its model service.",
        class: "provider_error",
      });
    }),
  );
});

describe("Bob forms, command output and approvals", () => {
  const flavor = makeBobAcpAdapterFlavor({
    instanceId,
    settings: DEFAULT_BOB_SETTINGS,
    environment: {},
    signIn: { onSignInRequired: Effect.void, onSessionStarted: Effect.void },
    databasePath: "bob.db",
  });
  const form = (message: string, properties: Schema.Json) =>
    flavor.extractElicitationForm?.({
      sessionId: "bob-session",
      mode: "form",
      message,
      requestedSchema: { type: "object", properties },
    });

  it("asks the license as Accept or Decline and sends the boolean Bob requires", () => {
    const license = form("Accept the IBM license agreement to continue.", {
      accept: { type: "boolean", title: "I accept the IBM license agreement" },
    });
    assert.deepEqual(
      license?.questions.map((question) => [question.header, question.options.map((o) => o.label)]),
      [["IBM license", ["Accept", "Decline"]]],
    );
    assert.deepEqual(license?.respond({ accept: "true" }), {
      action: "accept",
      content: { accept: true },
    });
    assert.deepEqual(license?.respond({ accept: "false" }), { action: "decline" });
  });

  it("asks a follow-up as one question and sends typed text as `other`", () => {
    const followUp = form("Which color do you prefer?", {
      answer: {
        type: "string",
        oneOf: [
          { const: "Red", title: "Red" },
          { const: "Green", title: "Green" },
        ],
      },
      other: { type: "string", title: "Or type your own answer" },
    });
    assert.lengthOf(followUp?.questions ?? [], 1);
    assert.deepEqual(followUp?.respond({ answer: "Red" }), {
      action: "accept",
      content: { answer: "Red" },
    });
    assert.deepEqual(followUp?.respond({ answer: "teal" }), {
      action: "accept",
      content: { other: "teal" },
    });
  });

  it("shows a running command's whole output, not only its latest chunk", () => {
    const normalize = flavor.normalizeSessionUpdate ?? ((notification) => notification);
    const chunk = (text: string) =>
      normalize({
        sessionId: "bob-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "command",
          status: "in_progress",
          content: [{ type: "content", content: { type: "text", text } }],
        },
      }).update;
    chunk("line-1\n");
    const latest = chunk("line-2\n");
    assert.deepEqual("content" in latest ? latest.content : undefined, [
      { type: "content", content: { type: "text", text: "line-1\nline-2\n" } },
    ]);
  });

  it("offers Always allow only when Bob does", () => {
    const decisions = (kinds: ReadonlyArray<"allow_once" | "allow_always" | "reject_once">) =>
      flavor
        .approvalOptions?.({
          sessionId: "bob-session",
          toolCall: { toolCallId: "write" },
          options: kinds.map((kind) => ({ optionId: kind, name: kind, kind })),
        })
        .map((option) => option.decision);
    assert.deepEqual(decisions(["allow_once", "reject_once"]), ["accept", "decline", "cancel"]);
    assert.deepEqual(decisions(["allow_once", "allow_always", "reject_once"]), [
      "accept",
      "acceptForSession",
      "decline",
      "cancel",
    ]);
  });
});
