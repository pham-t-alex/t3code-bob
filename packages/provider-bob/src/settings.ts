import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const BobSettings = makeProviderSettingsSchema(
  {
    // Off by default like Kiro: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("bob").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        providerSettingsForm: { placeholder: "bob", clearWhenEmpty: "omit" },
      }),
    ),
    // The settings form edits text, so the number is stored as typed.
    monthlyBobcoinLimit: Schema.optionalKey(
      TrimmedString.check(Schema.isPattern(/^[1-9]\d{0,8}(\.\d+)?$/)),
    ).pipe(
      Schema.annotateKey({
        title: "Monthly Bobcoin limit",
        description:
          "Your monthly Bobcoin allowance. Usage limits then show how much of it Bob has used since the last reset, added up across connected computers. Set the same allowance and reset on each computer.",
        providerSettingsForm: { placeholder: "None", clearWhenEmpty: "omit" },
      }),
    ),
    allowanceResetDay: Schema.optionalKey(
      TrimmedString.check(Schema.isPattern(/^([1-9]|[12]\d|3[01])$/)),
    ).pipe(
      Schema.annotateKey({
        title: "Allowance reset day",
        description:
          "Day of the month the allowance resets. A shorter month resets on its last day.",
        providerSettingsForm: { placeholder: "1", clearWhenEmpty: "omit" },
      }),
    ),
    allowanceResetTime: Schema.optionalKey(
      TrimmedString.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
    ).pipe(
      Schema.annotateKey({
        title: "Allowance reset time",
        description: "24-hour time of day the allowance resets, as HH:MM.",
        providerSettingsForm: { placeholder: "00:00", clearWhenEmpty: "omit" },
      }),
    ),
    allowanceResetTimeZone: Schema.optionalKey(
      TrimmedString.check(
        Schema.isPattern(/^(?:[+-](?:[01]\d|2[0-3]):[0-5]\d|[A-Za-z][\w+\-/]*)$/),
      ),
    ).pipe(
      Schema.annotateKey({
        title: "Allowance reset time zone",
        description: "Time zone of the reset time, such as UTC, America/New_York or +05:30.",
        providerSettingsForm: { placeholder: "UTC", clearWhenEmpty: "omit" },
      }),
    ),
  },
  {
    order: [
      "binaryPath",
      "monthlyBobcoinLimit",
      "allowanceResetDay",
      "allowanceResetTime",
      "allowanceResetTimeZone",
    ],
  },
);
export type BobSettings = typeof BobSettings.Type;
