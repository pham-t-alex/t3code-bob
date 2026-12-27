import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";

import { BobSettings } from "../settings.ts";
import type { BobAdapterDriverEnv } from "./adapter.ts";
import {
  bobAllowance,
  bobDatabasePath,
  bobUsageReader,
  type BobUsageReaderEnv,
  readBobUsageLimits,
} from "./usage.ts";
import { makeBobAuth } from "./auth.ts";
import { discoverBobCatalog } from "./discovery.ts";
import {
  bobModels,
  buildInitialBobProviderSnapshot,
  checkBobProviderStatus,
  readCachedBobSignIn,
  withBobSignIn,
} from "./status.ts";

const DRIVER_KIND = ProviderDriverKind.make("bob");
const decodeBobSettings = Schema.decodeSync(BobSettings);
// Bob has no update command, so only the package manager that installed it can update it.
const bobMaintenance = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@ibm/bob",
  nativeUpdate: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "IBM Bob does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type BobDriverEnv =
  | BobAdapterDriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions;

export const BobDriver: ProviderDriver<BobSettings, BobDriverEnv, BobUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "IBM Bob",
    supportsMultipleInstances: true,
  },
  usage: bobUsageReader,
  configSchema: BobSettings,
  defaultConfig: (): BobSettings => decodeBobSettings({}),
  create: Effect.fn("BobDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies BobSettings;
    const usesApiKey = Boolean(processEnv.BOB_API_KEY?.trim());
    const { paths } = yield* ProviderHost.ProviderHost;
    const signIn = yield* Ref.make<"unknown" | "unauthenticated" | "authenticated">(
      // An API key's result says nothing about SSO, and the key may have changed.
      !usesApiKey && (yield* readCachedBobSignIn(paths.providerStatusCacheDir, instanceId))
        ? "authenticated"
        : "unknown",
    );
    const allowance = bobAllowance(effectiveConfig);
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const path = yield* Path.Path;
    const databasePath = bobDatabasePath(path, homeDirectory);
    const fileSystem = yield* FileSystem.FileSystem;
    const discoverCatalog = (cwd?: string) =>
      discoverBobCatalog(homeDirectory, cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    const withGlobalCatalog = (draft: ServerProviderDraft) =>
      effectiveConfig.enabled
        ? discoverCatalog().pipe(
            Effect.map((catalog) => ({
              ...draft,
              models: bobModels(catalog.modes),
              slashCommands: catalog.skills,
            })),
          )
        : Effect.succeed(draft);
    const withMonthlyLimit = (draft: ServerProviderDraft) =>
      effectiveConfig.enabled && allowance !== undefined
        ? Clock.currentTimeMillis.pipe(
            Effect.flatMap((nowMs) => readBobUsageLimits(databasePath, allowance, nowMs)),
            Effect.map((usageLimits) => ({ ...draft, usageLimits })),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          )
        : Effect.succeed(draft);
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(bobMaintenance, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
        npmCacheDir: path.join(paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<BobSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialBobProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkBobProviderStatus(effectiveConfig, processEnv).pipe(
        Effect.zipWith(Ref.get(signIn), (draft, state) => withBobSignIn(draft, state, usesApiKey)),
        Effect.flatMap(withMonthlyLimit),
        Effect.flatMap(withGlobalCatalog),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: current, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((capabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(current, capabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap(publishSnapshot),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build IBM Bob snapshot.",
            cause,
          }),
      ),
    );

    const scope = yield* Scope.Scope;
    // Refreshes in the background so a session start never waits on `bob --version`.
    const recordSignIn = (state: "unauthenticated" | "authenticated") =>
      Ref.getAndSet(signIn, state).pipe(
        Effect.flatMap((previous) =>
          previous === state
            ? Effect.void
            : snapshot.refresh.pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid),
        ),
      );
    // An API-key instance stays out of the shared SSO binding, so SSO sign-in never stops its sessions.
    const auth = usesApiKey
      ? undefined
      : yield* makeBobAuth({
          instanceId,
          settings: effectiveConfig,
          cwd: paths.cwd,
          environment: processEnv,
          onSignedIn: recordSignIn("authenticated"),
        });

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeBobAdapterDriver }) =>
        makeBobAdapterDriver({
          onSignInRequired: recordSignIn("unauthenticated"),
          onSessionStarted: recordSignIn("authenticated"),
        }).create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
        }),
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      listsWorkspaceModels: true,
      // A project's `.bob` folder adds its own skills and custom modes to the global ones.
      snapshotForCwd: (cwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([snapshot.getSnapshot, discoverCatalog(cwd)]).pipe(
              Effect.map(([machineSnapshot, catalog]) => {
                const models = bobModels(catalog.modes);
                return {
                  ...machineSnapshot,
                  slashCommands: catalog.skills,
                  ...(JSON.stringify(models) === JSON.stringify(machineSnapshot.models)
                    ? {}
                    : { models, workspaceModels: models }),
                };
              }),
            ),
      ...(auth ? { auth } : {}),
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
