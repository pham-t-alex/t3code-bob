import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

/** Bob has no edits-only approval mode, so T3 offers Supervised and Full access. */
export const BOB_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

/** The composer's Bob mode option. */
export const BOB_MODE_OPTION_ID = "mode";
export const BOB_DEFAULT_MODE = "agent";
