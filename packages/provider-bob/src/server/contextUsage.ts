import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

type BobRuntime = AcpSessionRuntime.AcpSessionRuntime["Service"];
type SessionUpdateHandler = Parameters<BobRuntime["handleSessionUpdate"]>[0];

// Bob's usual maximum, for a task whose saved model has no size.
const BOB_CONTEXT_WINDOW_TOKENS = 270_000;

const positiveInteger = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/**
 * The context size of a task's latest response (`tasks.costs`) and its model's maximum
 * (`tasks.env`), read without writing to `bob.db`. Undefined when the task, the database or the
 * size is not there.
 */
const readBobContext = Effect.fn("readBobContext")(function* (
  databasePath: string,
  taskId: string,
) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Give up at once on Bob's write locks; the next turn reads again.
    yield* sql.unsafe("PRAGMA busy_timeout = 0");
    const rows = yield* sql.unsafe<{ readonly tokens: unknown; readonly size: unknown }>(
      `SELECT CASE WHEN json_valid(costs) THEN json_extract(costs, '$.contextTokens') END AS tokens,
         CASE WHEN json_valid(env) THEN json_extract(env, '$.model.contextWindow') END AS size
       FROM tasks WHERE id = ?`,
      [taskId],
    );
    const used = positiveInteger(rows[0]?.tokens);
    return used === undefined
      ? undefined
      : { used, size: positiveInteger(rows[0]?.size) ?? BOB_CONTEXT_WINDOW_TOKENS };
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: databasePath, readonly: true })),
    Effect.catchCause(() => Effect.undefined),
  );
});

/**
 * Bob sends no `usage_update`, so after each prompt this reads the session's context size from
 * `bob.db` and hands the adapter's update handlers one.
 */
export const withBobContextUsage = Effect.fn("withBobContextUsage")(function* (
  runtime: BobRuntime,
  databasePath: string,
) {
  const handlers = yield* Ref.make<ReadonlyArray<SessionUpdateHandler>>([]);
  const sessionId = yield* Ref.make<string | undefined>(undefined);
  const remember = <A extends { readonly sessionId: string }, E, R>(
    started: Effect.Effect<A, E, R>,
  ) => Effect.tap(started, (result) => Ref.set(sessionId, result.sessionId));
  // A context row is not worth failing a turn over.
  const reportContextUsage = Effect.gen(function* () {
    const id = yield* Ref.get(sessionId);
    if (id === undefined) return;
    const context = yield* readBobContext(databasePath, id);
    if (context === undefined) return;
    for (const handler of yield* Ref.get(handlers)) {
      yield* handler({
        sessionId: id,
        update: { sessionUpdate: "usage_update", ...context },
      });
    }
  }).pipe(Effect.ignore);
  return {
    ...runtime,
    handleSessionUpdate: (handler) =>
      Ref.update(handlers, (current) => [...current, handler]).pipe(
        Effect.andThen(runtime.handleSessionUpdate(handler)),
      ),
    start: () => remember(runtime.start()),
    loadSession: (id, options) => remember(runtime.loadSession(id, options)),
    resumeSession: (id, options) => remember(runtime.resumeSession(id, options)),
    forkSession: (id, options, meta) => remember(runtime.forkSession(id, options, meta)),
    prompt: (payload, options) =>
      runtime.prompt(payload, options).pipe(Effect.tap(() => reportContextUsage)),
  } satisfies BobRuntime;
});
