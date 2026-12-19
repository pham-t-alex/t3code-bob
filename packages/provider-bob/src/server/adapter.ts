import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterFlavor,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import type { BobSettings } from "../settings.ts";
import {
  applyBobMode,
  bobAutoApproves,
  bobPermissionDisposition,
  bobSetupRefusal,
  explainBobSetupRefusal,
  isBobAuthRequired,
  isBobModeRefusal,
  makeBobAcpRuntime,
} from "./acpSupport.ts";
import { BOB_MODE_OPTION_ID } from "./constants.ts";
import { withBobContextUsage } from "./contextUsage.ts";

const BOB_PROVIDER = ProviderDriverKind.make("bob");
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

/**
 * Bob's prompt errors say what went wrong, but T3 hides agent error text by default and
 * shows only "Provider turn failed.", so show Bob's own message (bounded and redacted).
 */
function bobPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) && cause.errorMessage.trim()
      ? { message: cause.errorMessage, code: String(cause.code) }
      : {}),
    class: "provider_error",
  });
}

/** Reports what each Bob session start learned about sign-in. */
export interface BobSignInObserver {
  readonly onSignInRequired: Effect.Effect<void>;
  readonly onSessionStarted: Effect.Effect<void>;
}

interface BobAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: BobSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly signIn: BobSignInObserver;
  /** Bob's task database, where it keeps each task's context size. */
  readonly databasePath: string;
  /** Replaces the `bob acp` launch in tests. */
  readonly makeRuntime?: AcpAdapterFlavor["makeRuntime"];
}

export function makeBobAcpAdapterFlavor(options: BobAdapterOptions): AcpAdapterFlavor {
  // `--auto-approve` is fixed at launch; a runtime-mode change restarts and resumes the session.
  const launchBob: AcpAdapterFlavor["makeRuntime"] = ({
    runtimePolicy,
    processEnvironment,
    ...input
  }) =>
    makeBobAcpRuntime({
      ...input,
      settings: options.settings,
      autoApprove: bobAutoApproves(runtimePolicy),
      environment: { ...options.environment, ...processEnvironment },
    });
  return {
    driver: BOB_PROVIDER,
    runtimeHarness: "Bob",
    capabilities: AcpProviderCapabilities,
    makeRuntime: (runtimeInput) =>
      (options.makeRuntime ?? launchBob)(runtimeInput).pipe(
        Effect.flatMap((runtime) => withBobContextUsage(runtime, options.databasePath)),
        Effect.map((runtime) => ({
          ...runtime,
          start: () =>
            runtime.start().pipe(
              Effect.tap(() => options.signIn.onSessionStarted),
              Effect.tapError((cause) =>
                isBobAuthRequired(cause) ? options.signIn.onSignInRequired : Effect.void,
              ),
              Effect.mapError((cause) => explainBobSetupRefusal(options.instanceId, cause)),
            ),
        })),
      ),
    // Also ends retries for a trust, license or mode refusal, which only the user can clear.
    requiresSignIn: (cause) =>
      isBobAuthRequired(cause) || bobSetupRefusal(cause) !== undefined || isBobModeRefusal(cause),
    permissionDisposition: bobPermissionDisposition,
    promptFailure: bobPromptFailure,
    // Bob has no model choice (`session/set_model` is unsupported); its selection carries the mode.
    applyModelSelection: ({ runtime, modelSelection }) =>
      applyBobMode(options.instanceId, runtime, modelSelection),
    ownedModelOptionIds: [BOB_MODE_OPTION_ID],
  };
}

export type BobAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeBobAdapterDriver = (
  signIn: BobSignInObserver,
): ProviderAdapterDriver<BobSettings, BobAdapterDriverEnv> => ({
  create: Effect.fn("BobAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<BobSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      const path = yield* Path.Path;
      return yield* makeAcpAdapter({
        instanceId: input.instanceId,
        flavor: makeBobAcpAdapterFlavor({
          instanceId: input.instanceId,
          settings: { ...input.config, enabled: input.enabled },
          environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
          signIn,
          databasePath: path.join(yield* HostProcess.HomeDirectory, ".bob", "db", "bob.db"),
        }),
        selfInvocation: yield* resolveSelfInvocation(),
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: BOB_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: BOB_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create the IBM Bob ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
