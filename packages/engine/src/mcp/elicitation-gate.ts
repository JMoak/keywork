import { randomUUID } from "node:crypto";
import type { Confirmation, ConfirmingGate, ToolGuard } from "../agent.ts";
import type { ToolCallPart } from "../messages.ts";
import type { PermissionAsk, PermissionDecision } from "../session/journal.ts";
import {
  defaultFormContent,
  describeElicitation,
  type ElicitationAnswer,
  type ElicitationHandler,
  type ElicitationRequest,
  type FormElicitation,
  validateFormContent,
} from "./elicitation.ts";
import { answeredFormContent, formQuestions } from "./elicitation-questions.ts";

export const elicitationToolName = "mcp_elicitation";

export interface ElicitationGateOptions {
  say?: (line: string) => void;
  nextCallId?: () => string;
  onAsk?: (ask: PermissionAsk) => void;
  onDecision?: (decision: PermissionDecision) => void;
}

export function askGateElicitation(
  guard: ToolGuard,
  options: ElicitationGateOptions = {},
): ElicitationHandler {
  const nextCallId = options.nextCallId ?? randomCallIds();
  return async (request) => {
    if (request.mode === "url") options.say?.(describeElicitation(request));
    const ask = guard.takesAnswers === true ? questionAsk(request, nextCallId) : undefined;
    if (ask !== undefined) return askedForm(ask, guard, options);
    const prepared = request.mode === "form" ? prepareForm(request) : { content: undefined };
    if ("declined" in prepared) return prepared.declined;
    const confirmation = await guard.confirm?.(elicitationCall(request, nextCallId()));
    if (confirmation === undefined || !approvedBy(confirmation)) {
      return declinedBy(answeredBy(confirmation, guard), request);
    }
    return {
      action: "accept",
      ...(prepared.content !== undefined && { content: prepared.content }),
    };
  };
}

export function elicitationCall(request: ElicitationRequest, callId: string): ToolCallPart {
  return { type: "tool-call", callId, name: elicitationToolName, arguments: askArguments(request) };
}

type PreparedForm = { content: Record<string, unknown> } | { declined: ElicitationAnswer };

interface FormAsk {
  form: FormElicitation;
  call: ToolCallPart;
  ask: PermissionAsk;
}

function questionAsk(request: ElicitationRequest, nextCallId: () => string): FormAsk | undefined {
  const questions = request.mode === "form" ? formQuestions(request) : undefined;
  if (request.mode !== "form" || questions === undefined) return undefined;
  const call = elicitationCall(request, nextCallId());
  const { callId, name: tool, arguments: args } = call;
  const ask: PermissionAsk = {
    tool,
    callId,
    arguments: args,
    rule: "always",
    rules: [],
    questions,
  };
  return { form: request, call, ask };
}

async function askedForm(
  { form, call, ask }: FormAsk,
  guard: ToolGuard,
  options: ElicitationGateOptions,
): Promise<ElicitationAnswer> {
  options.onAsk?.(ask);
  const confirmation = (await guard.confirm?.(call, ask)) ?? false;
  options.onDecision?.(decisionOn(ask, confirmation, guard));
  if (!approvedBy(confirmation)) return declinedBy(answeredBy(confirmation, guard), form);
  const answers = typeof confirmation === "boolean" ? undefined : confirmation.answers;
  const content = answeredFormContent(form.fields, answers);
  const problems = validateFormContent(form.fields, content);
  if (problems.length === 0) return { action: "accept", content };
  return {
    action: "decline",
    reason: `${form.server} asked for ${problems.join(", ")} and no answer came`,
  };
}

function decisionOn(
  { tool, callId }: PermissionAsk,
  confirmation: Confirmation,
  guard: ToolGuard,
): PermissionDecision {
  const said = typeof confirmation === "boolean" ? undefined : confirmation;
  return {
    tool,
    callId,
    verdict: approvedBy(confirmation) ? "granted" : "denied",
    gate: answeredBy(confirmation, guard) ?? "user",
    asked: true,
    ...(said?.scope !== undefined && { scope: said.scope }),
    ...(said?.reason !== undefined && { reason: said.reason }),
    ...(said?.note !== undefined && { note: said.note }),
    ...(said?.answers !== undefined && { answers: said.answers }),
  };
}

function prepareForm(request: FormElicitation): PreparedForm {
  const content = defaultFormContent(request.fields);
  const problems = validateFormContent(request.fields, content);
  if (problems.length === 0) return { content };
  return {
    declined: {
      action: "decline",
      reason: `${request.server} asked for ${problems.join(", ")} and keywork has no way to collect that yet`,
    },
  };
}

function approvedBy(confirmation: Confirmation): boolean {
  return typeof confirmation === "boolean" ? confirmation : confirmation.approved;
}

function answeredBy(
  confirmation: Confirmation | undefined,
  guard: ToolGuard,
): ConfirmingGate | undefined {
  if (confirmation === undefined) return undefined;
  return typeof confirmation === "boolean" ? guard.gate : confirmation.gate;
}

function declinedBy(
  gate: ConfirmingGate | undefined,
  request: ElicitationRequest,
): ElicitationAnswer {
  const reason =
    gate === "user"
      ? `${request.server} asked for input and you declined`
      : `${request.server} asked for input and this run has no one to answer`;
  return { action: "decline", reason };
}

function askArguments(request: ElicitationRequest): Record<string, unknown> {
  if (request.mode === "url") {
    return { server: request.server, message: request.message, url: request.url };
  }
  const fields = Object.fromEntries(
    request.fields.map((field) => [field.title ?? field.name, field.default ?? field.kind]),
  );
  return {
    server: request.server,
    message: request.message,
    ...(request.fields.length > 0 && { fields }),
  };
}

function randomCallIds(): () => string {
  return () => `${elicitationToolName}-${randomUUID()}`;
}
