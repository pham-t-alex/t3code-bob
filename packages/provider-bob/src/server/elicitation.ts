import type * as EffectAcpSchema from "effect-acp/compat";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  parseElicitationForm,
  type ElicitationQuestionForm,
} from "@t3tools/provider-acp/server/elicitationForm";

const ACCEPT_FIELD = "accept";
const ANSWER_FIELD = "answer";
const OTHER_FIELD = "other";

const decodeProperties = Schema.decodeUnknownOption(
  Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }),
);
const decodeAcceptField = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("boolean"), title: Schema.optional(Schema.String) }),
);

/**
 * Bob asks for the IBM license on a session's first prompt with one boolean, `accept`, and
 * fails the prompt on any other reply. Its title is Bob's wording in Bob's display language.
 * Another server's form can have the same shape, so only a license title gets the license header.
 */
function acceptForm(
  request: EffectAcpSchema.CreateElicitationRequest,
  properties: Readonly<Record<string, unknown>>,
): ElicitationQuestionForm | undefined {
  const field = Option.getOrUndefined(decodeAcceptField(properties[ACCEPT_FIELD]));
  if (field === undefined || Object.keys(properties).length !== 1) return undefined;
  const statement = field.title?.trim() || "Accept";
  return {
    questions: [
      {
        id: ACCEPT_FIELD,
        header: /licen/i.test(`${statement} ${request.message}`) ? "IBM license" : "Confirm",
        question: request.message.trim() || statement,
        options: [
          { label: "Accept", description: statement, value: "true" },
          { label: "Decline", description: "Bob will not continue.", value: "false" },
        ],
        allowCustomAnswer: false,
      },
    ],
    respond: (answers) =>
      answers[ACCEPT_FIELD] === "true" || answers[ACCEPT_FIELD] === true
        ? { action: "accept", content: { [ACCEPT_FIELD]: true } }
        : { action: "decline" },
  };
}

/**
 * Bob's follow-up question offers suggestions in `answer` and takes typed text
 * in `other`. A single-choice one is asked as one question whose custom answer
 * goes to `other`; a multi-select keeps the two fields the shared form makes.
 */
function followUpForm(
  request: EffectAcpSchema.CreateElicitationRequest,
  properties: Readonly<Record<string, unknown>>,
): ElicitationQuestionForm | undefined {
  const ids = Object.keys(properties);
  if (ids.length !== 2 || !ids.includes(ANSWER_FIELD) || !ids.includes(OTHER_FIELD)) {
    return undefined;
  }
  const parsed =
    "requestedSchema" in request
      ? parseElicitationForm(request.requestedSchema, request.message)
      : undefined;
  const answer = parsed?.questions.find((question) => question.id === ANSWER_FIELD);
  if (answer === undefined || answer.multiSelect === true || answer.options.length === 0) {
    return undefined;
  }
  const suggestions = new Set(answer.options.map((option) => option.value ?? option.label));
  const { allowCustomAnswer: _allowCustomAnswer, required: _required, ...question } = answer;
  return {
    questions: [{ ...question, header: "Question", question: request.message.trim() || "Answer" }],
    respond: (answers) => {
      const value = answers[ANSWER_FIELD];
      if (typeof value !== "string" || value.trim().length === 0) return { action: "cancel" };
      return suggestions.has(value)
        ? { action: "accept", content: { [ANSWER_FIELD]: value } }
        : { action: "accept", content: { [OTHER_FIELD]: value } };
    },
  };
}

/** Bob's own forms; anything else, such as an MCP server's form, takes the shared mapping. */
export function bobElicitationForm(
  request: EffectAcpSchema.CreateElicitationRequest,
): ElicitationQuestionForm | undefined {
  if (request.mode !== "form" || !("requestedSchema" in request)) return undefined;
  const properties = Option.getOrUndefined(decodeProperties(request.requestedSchema))?.properties;
  if (properties === undefined) return undefined;
  return acceptForm(request, properties) ?? followUpForm(request, properties);
}
