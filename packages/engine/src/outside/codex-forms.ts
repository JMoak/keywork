import type { ChildOutcome } from "../bus.ts";
import type { Usage } from "../messages.ts";
import { commandResult } from "../tools/command-run.ts";
import type { Tool } from "../tools.ts";
import {
  type OutsideWords,
  picturesOnly,
  type TurnSettings,
  type VendorEnding,
  type VendorResult,
} from "./dialect.ts";
import { type Fields, fieldsOf, isRecord, listIn, numberIn, textIn } from "./fields.ts";
import { LimitReachedError } from "./limit.ts";
import type { VendorFileChange } from "./tools.ts";
import type { OutsideModel, PlanReading, PlanWindow, Question, QuestionAnswers } from "./types.ts";

export const signInFirst = "Sign in with the program itself: run `codex login` in a terminal";

export function modelOf({ model }: TurnSettings): Fields {
  return model === undefined ? {} : { model };
}

export function inputOf({ text, images }: OutsideWords): Fields[] {
  return [
    ...(picturesOnly({ text, images }) ? [] : [{ type: "text", text, text_elements: [] }]),
    ...images.map(({ mediaType, data }) => ({
      type: "image",
      url: `data:${mediaType};base64,${data}`,
    })),
  ];
}

export function offered({ name, description, parameters }: Tool): Fields {
  return { type: "function", name, description, inputSchema: parameters };
}

export function commandIn(
  fields: Fields,
  cwd: string,
): { command: string; cwd: string; onlyReads: boolean } {
  const actions = listIn(fields, "commandActions").map((action) => fieldsOf(action).type);
  return {
    command: textIn(fields, "command") ?? "",
    cwd: textIn(fields, "cwd") ?? cwd,
    onlyReads: actions.length > 0 && actions.every((kind) => readingActions.has(kind)),
  };
}

const readingActions: ReadonlySet<unknown> = new Set(["read", "listFiles", "search"]);

export function changeOf(change: unknown): VendorFileChange[] {
  const fields = fieldsOf(change);
  const { type, move_path: movedTo } = fieldsOf(fields.kind);
  const path = textIn(fields, "path");
  if (path === undefined || (type !== "add" && type !== "delete" && type !== "update")) return [];
  return [
    {
      path,
      kind: type,
      diff: textIn(fields, "diff") ?? "",
      ...(typeof movedTo === "string" && { movedTo }),
    },
  ];
}

export function resultOf(item: Fields): VendorResult {
  switch (item.type) {
    case "commandExecution":
      return commandResultOf(item);
    case "fileChange":
      return fileResults[String(item.status)] ?? fileResults.failed ?? unclearResult;
    case "mcpToolCall":
      return serverResultOf(item);
    default:
      return { output: "done", isError: false, ran: true };
  }
}

const unclearResult: VendorResult = { output: "failed", isError: true, ran: true };

const fileResults: Readonly<Record<string, VendorResult>> = {
  completed: { output: "changed", isError: false, ran: true },
  declined: { output: "not changed: it was refused", isError: true, ran: false },
  failed: { output: "not changed: the change did not apply", isError: true, ran: false },
};

function commandResultOf(item: Fields): VendorResult {
  if (item.status === "declined") {
    return { output: "not run: it was refused", isError: true, ran: false };
  }
  const exitCode = numberIn(item, "exitCode");
  const printed = textIn(item, "aggregatedOutput") ?? "";
  if (exitCode === undefined) {
    return { output: printed, isError: item.status !== "completed", ran: true };
  }
  return { output: commandResult(printed, exitCode), isError: false, ran: true, exitCode };
}

function serverResultOf(item: Fields): VendorResult {
  const said = listIn(fieldsOf(item.result), "content").flatMap(
    (part) => textIn(fieldsOf(part), "text") ?? [],
  );
  const failure = textIn(fieldsOf(item.error), "message");
  return { output: failure ?? said.join("\n"), isError: item.status !== "completed", ran: true };
}

/**
 * How Codex says its use is paid: covered by the plan he signed in with, by the token (left out), or
 * unknown when the account does not say or its plan charges by use.
 */
export function billedIn(accountRead: unknown): Usage["billed"] {
  const account = fieldsOf(fieldsOf(accountRead).account);
  if (account.type === "chatgpt") {
    return chargedByUse.test(textIn(account, "planType") ?? "") ? "unknown" : "plan";
  }
  return paidByTheToken.has(account.type) ? undefined : "unknown";
}

const chargedByUse = /_usage_based$/;

const paidByTheToken: ReadonlySet<unknown> = new Set(["apiKey", "amazonBedrock", "gcp"]);

export function usageOf(last: Fields, billed: Usage["billed"]): Usage {
  const cacheRead = numberIn(last, "cachedInputTokens") ?? 0;
  const cacheWritten = numberIn(last, "cacheWriteInputTokens") ?? 0;
  const input = numberIn(last, "inputTokens") ?? 0;
  return {
    inputTokens: Math.max(0, input - cacheRead - cacheWritten),
    outputTokens: numberIn(last, "outputTokens") ?? 0,
    ...(cacheRead > 0 && { cacheReadInputTokens: cacheRead }),
    ...(cacheWritten > 0 && { cacheCreationInputTokens: cacheWritten }),
    ...(billed !== undefined && { billed }),
  };
}

export function endingOf(turn: Fields): VendorEnding {
  if (turn.status === "interrupted") return { outcome: "interrupted" };
  if (turn.status !== "failed") return { outcome: "completed" };
  const { message, codexErrorInfo } = fieldsOf(turn.error);
  if (codexErrorInfo === "unauthorized") {
    return { outcome: "failed", error: new Error(`Codex is not signed in · ${signInFirst}`) };
  }
  const why = typeof message === "string" && message !== "" ? message : "it gave no reason";
  const words = `Codex could not finish this turn · ${why}`;
  const limited = codexErrorInfo === "usageLimitExceeded";
  return { outcome: "failed", error: limited ? new LimitReachedError(words) : new Error(words) };
}

export function helperOutcome(status: unknown): ChildOutcome {
  if (status === "interrupted" || status === "shutdown") return "interrupted";
  return status === "failed" || status === "errored" || status === "notFound"
    ? "failed"
    : "completed";
}

export function questionOf(asked: Fields): Question {
  const options = Array.isArray(asked.options) ? asked.options.map(fieldsOf) : [];
  const header = textIn(asked, "header");
  return {
    id: textIn(asked, "id") ?? "question",
    text: textIn(asked, "question") ?? "",
    ...(header !== undefined && header !== "" && { header }),
    choices: options.map((option) => {
      const detail = textIn(option, "description");
      return { label: textIn(option, "label") ?? "", ...(detail && { detail }) };
    }),
    ...((asked.isOther === true || options.length === 0) && { free: true }),
  };
}

export function vendorAnswers(answers: QuestionAnswers | undefined): Fields {
  return Object.fromEntries(
    Object.entries(answers ?? {}).map(([id, given]) => [id, { answers: [...given] }]),
  );
}

export function toolAnswer(text: string, success: boolean): Fields {
  return { contentItems: [{ type: "inputText", text }], success };
}

export function serverAnswer(accepted: boolean): Fields {
  return { action: accepted ? "accept" : "decline", content: accepted ? {} : null, _meta: null };
}

export function hasFields(schema: unknown): boolean {
  return Object.keys(fieldsOf(fieldsOf(schema).properties)).length > 0;
}

export async function everyModel(
  ask: (method: string, params: Fields) => Promise<unknown>,
): Promise<OutsideModel[]> {
  const models: OutsideModel[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < mostModelPages; page += 1) {
    const answer = fieldsOf(await ask("model/list", cursor === undefined ? {} : { cursor }));
    models.push(...listIn(answer, "data").flatMap(modelIn));
    cursor = textIn(answer, "nextCursor");
    if (cursor === undefined) break;
  }
  return models;
}

const mostModelPages = 20;

function modelIn(listed: unknown): OutsideModel[] {
  const model = fieldsOf(listed);
  const id = textIn(model, "model") ?? textIn(model, "id");
  if (id === undefined || model.hidden === true) return [];
  const note = textIn(model, "description");
  const startingEffort = textIn(model, "defaultReasoningEffort");
  return [
    {
      id,
      label: textIn(model, "displayName") ?? id,
      ...(note !== undefined && note !== "" && { note }),
      efforts: listIn(model, "supportedReasoningEfforts").flatMap(
        (effort) => textIn(fieldsOf(effort), "reasoningEffort") ?? [],
      ),
      ...(startingEffort !== undefined && { startingEffort }),
      ...(model.isDefault === true && { starting: true }),
    },
  ];
}

export function planRead(answer: unknown): PlanReading {
  const { rateLimits, rateLimitsByLimitId } = fieldsOf(answer);
  const every = isRecord(rateLimitsByLimitId) ? Object.values(rateLimitsByLimitId) : [];
  return planOf(every.length > 0 ? every : [rateLimits]);
}

export function planOf(limits: readonly unknown[]): PlanReading {
  const known = limits.map(fieldsOf);
  const label = known.map((limit) => textIn(limit, "planType")).find((plan) => plan !== undefined);
  return {
    ...(label !== undefined && { label }),
    windows: known.flatMap(windowsOf),
    readAt: new Date().toISOString(),
  };
}

function windowsOf(limit: Fields): PlanWindow[] {
  const limitId = textIn(limit, "limitId") ?? wholePlan;
  const model =
    limitId === wholePlan
      ? undefined
      : (textIn(limit, "limitName") ?? textIn(limit, "normalModelSlug") ?? limitId);
  const own = fieldsOf(limit.individualLimit);
  const left = numberIn(own, "remainingPercent");
  return [
    ...["primary", "secondary"].flatMap((slot) => {
      const window = fieldsOf(limit[slot]);
      const usedPercent = numberIn(window, "usedPercent");
      if (usedPercent === undefined) return [];
      const label = lengthOf(numberIn(window, "windowDurationMins"));
      return [windowNamed(`${limitId}.${slot}`, label, usedPercent, window, model)];
    }),
    ...(left === undefined
      ? []
      : [windowNamed(`${limitId}.own`, "Your own limit", 100 - left, own, model)]),
  ];
}

const wholePlan = "codex";

function windowNamed(
  id: string,
  label: string,
  usedPercent: number,
  window: Fields,
  model: string | undefined,
): PlanWindow {
  const resetsAt = numberIn(window, "resetsAt");
  return {
    id,
    label,
    usedPercent,
    ...(resetsAt !== undefined && { resetsAt: new Date(resetsAt * 1_000).toISOString() }),
    ...(model !== undefined && { model }),
  };
}

function lengthOf(minutes: number | undefined): string {
  if (minutes === undefined) return "Limit";
  if (minutes === minutesInAWeek) return "Weekly";
  if (minutes % minutesInADay === 0) return `${minutes / minutesInADay} days`;
  return minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`;
}

const minutesInADay = 1_440;
const minutesInAWeek = 7 * minutesInADay;
