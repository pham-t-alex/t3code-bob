import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";

import { isBobAuthRequired } from "./acpSupport.ts";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const decodeErrorData = Schema.decodeUnknownOption(Schema.Struct({ details: Schema.String }));
const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      title: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
    }),
  ),
);

interface BobError {
  readonly name: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
}

const errorDetails = (cause: EffectAcpErrors.AcpRequestError) =>
  Option.getOrUndefined(decodeErrorData(cause.data))?.details;

/**
 * Bob reports a failed prompt as -32603 "Internal error" and puts the cause in
 * `data.details` as `<Name>: <JSON>`. The JSON's text follows Bob's display
 * language, so only the name is matched.
 */
function parseBobError(cause: EffectAcpErrors.AcpRequestError): BobError | undefined {
  const match = /^([A-Za-z]+Error): (\{.*\})$/su.exec(errorDetails(cause) ?? "");
  if (match === null) return undefined;
  const body = Option.getOrUndefined(decodeErrorBody(match[2]));
  return { name: match[1] ?? "", title: body?.title, description: body?.description };
}

const SIGN_IN_ERRORS: ReadonlySet<string> = new Set(["AuthError", "ApiKeyError"]);
const BUDGET_ERRORS: ReadonlySet<string> = new Set(["BudgetExceededError", "TrialExpiredError"]);

/** A session refused for sign-in, or a prompt Bob failed because its sign-in or key lapsed. */
export function bobRequiresSignIn(cause: unknown): boolean {
  if (!isAcpRequestError(cause)) return false;
  if (isBobAuthRequired(cause)) return true;
  const error = parseBobError(cause);
  return error !== undefined && SIGN_IN_ERRORS.has(error.name);
}

const errorText = (error: BobError) =>
  [error.title, error.description].filter((part) => part && part.trim().length > 0).join(": ");

/**
 * T3 hides agent error text by default and shows only "Provider turn failed.", so this
 * shows Bob's own account and gateway messages (bounded and redacted) instead.
 */
export function bobPromptFailure(cause: unknown): OrchestrationV2ProviderFailure | undefined {
  if (!isAcpRequestError(cause)) return undefined;
  const error = parseBobError(cause);
  if (error === undefined) {
    const message = errorDetails(cause)?.trim() || cause.errorMessage.trim();
    return makeProviderFailure({
      cause,
      ...(message ? { message } : {}),
      code: String(cause.code),
      class: "provider_error",
    });
  }
  const message = errorText(error) || undefined;
  if (BUDGET_ERRORS.has(error.name)) {
    return makeProviderFailure({
      cause,
      message: message ?? "IBM Bob's usage budget is used up.",
      code: error.name,
      class: "usage_limit",
      retryable: false,
    });
  }
  if (error.name === "RateLimitError") {
    return makeProviderFailure({
      cause,
      message: message ?? "IBM Bob is rate limited. Try again in a moment.",
      code: error.name,
      class: "usage_limit",
      retryable: true,
    });
  }
  if (SIGN_IN_ERRORS.has(error.name)) {
    return makeProviderFailure({
      cause,
      message:
        "IBM Bob is signed out. Sign in again in its provider settings, or check BOB_API_KEY, then send again.",
      code: error.name,
      class: "permission_error",
      retryable: false,
    });
  }
  return makeProviderFailure({
    cause,
    message: message ?? cause.errorMessage,
    code: error.name,
    class:
      error.name === "ConnectionError"
        ? "transport_error"
        : error.name === "TeamUserNotFoundError"
          ? "permission_error"
          : "provider_error",
    retryable: error.name === "ConnectionError" || error.name === "ServerError" ? true : null,
  });
}
