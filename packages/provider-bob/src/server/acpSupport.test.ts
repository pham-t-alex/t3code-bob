import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as EffectAcpErrors from "effect-acp/errors";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";

import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";

import {
  bobAutoApproves,
  bobPermissionDisposition,
  buildBobAcpSpawnInput,
  explainBobSetupRefusal,
} from "./acpSupport.ts";
import { bobLoginCallback, makeBobAuth, makeBobLoginUrlReader, matchBobRedirect } from "./auth.ts";
import { cachedBobSignIn, withBobSignIn } from "./status.ts";

const editRequest = {
  sessionId: "session-1",
  toolCall: { toolCallId: "tool-1", kind: "edit", title: "Write file" },
  options: [
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
} as unknown as EffectAcpSchema.RequestPermissionRequest;

describe("Bob ACP launch and approvals", () => {
  it("passes --auto-approve only for unrestricted Full access, never --trust", () => {
    const launch = (policy: Parameters<typeof bobAutoApproves>[0]) =>
      buildBobAcpSpawnInput({ binaryPath: "" }, "/work", { autoApprove: bobAutoApproves(policy) })
        .args;
    assert.deepEqual(launch({ runtimeMode: "full-access" }), ["acp", "--auto-approve"]);
    assert.deepEqual(launch({ runtimeMode: "approval-required" }), ["acp"]);
    assert.deepEqual(launch({ runtimeMode: "full-access", approvalPolicy: "on-request" }), ["acp"]);
    assert.deepEqual(launch({ runtimeMode: "full-access", sandboxPolicy: "read-only" }), ["acp"]);
    assert.equal(
      buildBobAcpSpawnInput({ binaryPath: "" }, "/work", { autoApprove: false }).command,
      "bob",
    );
  });

  it("sends every prompt Bob still asks under --auto-approve to the user", () => {
    assert.equal(
      bobPermissionDisposition({ runtimeMode: "full-access", cwd: "/work" }, editRequest),
      "ask",
    );
  });
});

describe("Bob sign-in", () => {
  const ready = {
    installed: true,
    status: "ready",
    auth: { status: "unknown" },
  } as unknown as ServerProviderDraft;

  it("offers sign-in after Bob refuses a session, unless an API key is set", () => {
    const signedOut = withBobSignIn(ready, "unauthenticated", false);
    assert.equal(signedOut.status, "warning");
    assert.equal(signedOut.auth.status, "unauthenticated");
    assert.equal(signedOut.setup?.canAuthenticate, true);
    const withKey = withBobSignIn(ready, "unauthenticated", true);
    assert.equal(withKey.setup?.canAuthenticate, false);
    assert.match(withKey.message ?? "", /BOB_API_KEY/);
    assert.equal(withBobSignIn(ready, "unknown", false).status, "ready");
  });

  it("reads the SSO link Bob logs to stderr, even split across chunks", () => {
    const read = makeBobLoginUrlReader();
    assert.equal(read("[info] Starting ACP server\n[info] Open https://login.exa"), undefined);
    assert.equal(
      read("mple.test/auth?state=a&b=c, then return.\n"),
      "https://login.example.test/auth?state=a&b=c",
    );
  });

  it("returns a pasted redirect only to the sign-in's own loopback callback", () => {
    const callback = bobLoginCallback(
      `https://login.example.test/login?callback_uri=${encodeURIComponent("http://127.0.0.1:41733/bob-callback")}&state=s1`,
    );
    assert.equal(callback?.href, "http://127.0.0.1:41733/bob-callback");
    assert.equal(
      matchBobRedirect(" http://127.0.0.1:41733/bob-callback?code=c1&state=s1 ", callback!)?.href,
      "http://127.0.0.1:41733/bob-callback?code=c1&state=s1",
    );
    for (const pasted of [
      "http://127.0.0.1:41734/bob-callback?code=c1",
      "http://127.0.0.1:41733/other?code=c1",
      "http://evil.example.test:41733/bob-callback?code=c1",
      "not a url",
    ]) {
      assert.equal(matchBobRedirect(pasted, callback!), undefined, pasted);
    }
    // A link without a loopback callback offers no paste-back.
    assert.equal(bobLoginCallback("https://login.example.test/login?state=s1"), undefined);
    assert.equal(
      bobLoginCallback(
        `https://login.example.test/login?callback_uri=${encodeURIComponent("https://evil.example.test/cb")}`,
      ),
      undefined,
    );
  });
});

// A real process and a real loopback request, so this runs on the wall clock.
it.live("finishes sign-in on a Linux host from the redirect the user pastes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bob-sign-in-test-" });
    // `node acp` in this folder stands in for `bob acp`.
    const agent = new URL("./testFixtures/bob-modes-agent.mjs", import.meta.url);
    yield* fileSystem.writeFileString(path.join(cwd, "acp"), `import("${agent.href}");`);
    const signedIn = yield* Deferred.make<void>();
    const auth = yield* makeBobAuth({
      instanceId: ProviderInstanceId.make("bob"),
      settings: { enabled: true, binaryPath: process.execPath },
      cwd,
      // No real `xdg-open` on this PATH, so the test never opens a browser.
      environment: { PATH: cwd, T3_BOB_MOCK_SIGN_IN: "1" },
      onSignedIn: Deferred.succeed(signedIn, undefined).pipe(Effect.asVoid),
    });
    const { flowId } = yield* auth.start("owner");
    const waitFor = (matches: (state: ProviderAuthState) => boolean) =>
      auth.subscribe("owner").pipe(
        Stream.filter((state) => matches(state) || state.phase === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    const shown = yield* waitFor((state) => state.interaction !== null);
    assert.equal(shown.phase, "waiting", shown.message ?? "");
    const callback = bobLoginCallback(shown.authorizationUrl ?? "");
    yield* auth.complete("owner", {
      flowId: flowId ?? "",
      callbackUrl: `${callback?.href}?code=c1&state=s1`,
    });
    yield* Deferred.await(signedIn);
    assert.equal((yield* waitFor((state) => state.phase === "succeeded")).phase, "succeeded");
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
  ),
);

describe("Bob setup refusals", () => {
  const instanceId = ProviderInstanceId.make("bob");
  const shown = (code: number, errorMessage: string) =>
    knownProviderFailureMessage(
      explainBobSetupRefusal(
        instanceId,
        new EffectAcpErrors.AcpRequestError({ code, errorMessage, method: "session/new" }),
      ),
    );

  it("explains Bob's untrusted folder and license refusals, and nothing else", () => {
    assert.match(
      shown(
        -32600,
        'Invalid request: Workspace "/work" is not trusted. Pass --trust to continue.',
      ) ?? "",
      /not to trust this folder/,
    );
    assert.match(shown(-32600, "Invalid request: accept the license first") ?? "", /license/);
    assert.equal(shown(-32600, "Invalid request: unknown session"), undefined);
    assert.equal(shown(-32603, "license server unreachable"), undefined);
  });
});

describe("Bob sign-in after a restart", () => {
  const cached = (value: unknown) => JSON.stringify(value);

  it("reuses only a cached SSO sign-in of the same Bob instance", () => {
    const signedIn = {
      driver: "bob",
      instanceId: "bob",
      auth: { status: "authenticated" },
      setup: { canAuthenticate: true },
    };
    assert.equal(cachedBobSignIn(cached(signedIn), "bob"), true);
    assert.equal(cachedBobSignIn(cached(signedIn), "bob-work"), false);
    assert.equal(cachedBobSignIn(cached({ ...signedIn, driver: "kiro" }), "bob"), false);
    assert.equal(
      cachedBobSignIn(cached({ ...signedIn, auth: { status: "unauthenticated" } }), "bob"),
      false,
    );
    assert.equal(
      cachedBobSignIn(cached({ ...signedIn, setup: { canAuthenticate: false } }), "bob"),
      false,
    );
    assert.equal(cachedBobSignIn("", "bob"), false);
    assert.equal(cachedBobSignIn("null", "bob"), false);
  });
});
