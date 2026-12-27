import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import type { BobSettings } from "../settings.ts";
import {
  applyBobMode,
  bobApprovalOptions,
  bobAutoApproves,
  bobPermissionDisposition,
  bobSetupRefusal,
  explainBobSetupRefusal,
  isBobModeRefusal,
  makeBobAcpRuntime,
} from "./acpSupport.ts";
import { BOB_MODE_OPTION_ID } from "./constants.ts";
import { makeBobCommandOutputAccumulator } from "./commandOutput.ts";
import { withBobContextUsage } from "./contextUsage.ts";
import { bobElicitationForm } from "./elicitation.ts";
import { bobPromptFailure, bobRequiresSignIn } from "./errors.ts";
import { extractBobSubagentUpdate } from "./subagents.ts";

const BOB_PROVIDER = ProviderDriverKind.make("bob");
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
    // Every listed tool is paid for on each reply; T3's full list more than doubles Bob's context.
    deferMcpTools: "proxy",
    makeRuntime: (runtimeInput) =>
      (options.makeRuntime ?? launchBob)(runtimeInput).pipe(
        Effect.flatMap((runtime) => withBobContextUsage(runtime, options.databasePath)),
        Effect.map((runtime) => ({
          ...runtime,
          start: () =>
            runtime.start().pipe(
              Effect.tap(() => options.signIn.onSessionStarted),
              Effect.tapError((cause) =>
                bobRequiresSignIn(cause) ? options.signIn.onSignInRequired : Effect.void,
              ),
              Effect.mapError((cause) => explainBobSetupRefusal(options.instanceId, cause)),
            ),
          prompt: (payload, promptOptions) =>
            runtime
              .prompt(payload, promptOptions)
              .pipe(
                Effect.tapError((cause) =>
                  bobRequiresSignIn(cause) ? options.signIn.onSignInRequired : Effect.void,
                ),
              ),
        })),
      ),
    // Also ends retries for a trust, license or mode refusal, which only the user can clear.
    requiresSignIn: (cause) =>
      bobRequiresSignIn(cause) || bobSetupRefusal(cause) !== undefined || isBobModeRefusal(cause),
    permissionDisposition: bobPermissionDisposition,
    approvalOptions: bobApprovalOptions,
    promptFailure: bobPromptFailure,
    extractElicitationForm: bobElicitationForm,
    normalizeSessionUpdate: makeBobCommandOutputAccumulator(),
    extractSubagentUpdate: extractBobSubagentUpdate,
    preferResumeSession: true,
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
      const environment = yield* mergeProviderInstanceEnvironment(
        input.environment,
        hostEnvironment,
      );
      return yield* makeAcpAdapter({
        instanceId: input.instanceId,
        flavor: makeBobAcpAdapterFlavor({
          instanceId: input.instanceId,
          settings: { ...input.config, enabled: input.enabled },
          environment,
          signIn,
          databasePath: path.join(yield* HostProcess.HomeDirectory, ".bob", "db", "bob.db"),
        }),
        selfInvocation: yield* resolveSelfInvocation(),
        environment,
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
