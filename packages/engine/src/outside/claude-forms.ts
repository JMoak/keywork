import type { ChildOutcome } from "../bus.ts";
import type { Usage } from "../messages.ts";
import { commandResult } from "../tools/command-run.ts";
import { ownModel } from "./claude-program.ts";
import {
  type OutsideWords,
  picturesOnly,
  type VendorEnding,
  type VendorResult,
} from "./dialect.ts";
import { type Fields, fieldsOf, isRecord, listIn, numberIn, textIn } from "./fields.ts";
import { LimitReachedError, type LimitSaid } from "./limit.ts";
import { withoutAccountDetails } from "./program.ts";
import type { OutsideModel, PlanReading, PlanWindow, Question, QuestionAnswers } from "./types.ts";

export const signInFirst = "Sign in with the program itself: run `claude auth login` in a terminal";

export function userMessage({ text, images }: OutsideWords, uuid: string): Fields {
  return {
    type: "user",
    uuid,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        ...(picturesOnly({ text, images }) ? [] : [{ type: "text", text }]),
        ...images.map(({ mediaType, data }) => ({
          type: "image",
          source: { type: "base64", media_type: mediaType, data },
        })),
      ],
    },
  };
}

export function modelsIn(greeting: Fields, settings: Fields | undefined): OutsideModel[] {
  const listed = listIn(greeting, "models").map(fieldsOf);
  const chosen = textIn(fieldsOf(settings?.effective), "model");
  return listed.flatMap((model) => {
    const id = textIn(model, "value");
    if (id === undefined) return [];
    const note = id === ownModel ? ownModelNote(chosen, listed) : undefined;
    return [modelIn(id, model, note ?? textIn(model, "description"))];
  });
}

function modelIn(id: string, model: Fields, note: string | undefined): OutsideModel {
  return {
    id,
    label: textIn(model, "displayName") ?? id,
    ...(note !== undefined && note !== "" && { note }),
    efforts: listIn(model, "supportedEffortLevels").filter((level) => typeof level === "string"),
    ...(id === ownModel && { starting: true }),
  };
}

function ownModelNote(chosen: string | undefined, listed: readonly Fields[]): string | undefined {
  if (chosen === undefined || chosen === ownModel) return undefined;
  const model = listed.find(({ value, resolvedModel }) => [value, resolvedModel].includes(chosen));
  return `As your own settings say: ${textIn(model ?? {}, "displayName") ?? chosen}`;
}

export function checksItself(greeting: Fields): boolean {
  return listIn(greeting, "models").some((model) => fieldsOf(model).supportsAutoMode === true);
}

export interface Account {
  readonly signedIn: boolean;
  readonly plan: string | undefined;
  readonly paidOtherwise: string | undefined;
}

export function accountIn(greeting: Fields): Account {
  const account = fieldsOf(greeting.account);
  const elsewhere = [undefined, "firstParty"].includes(textIn(account, "apiProvider"))
    ? undefined
    : textIn(account, "apiProvider");
  const key = namedSource(account, "apiKeySource");
  const plan = textIn(account, "subscriptionType");
  const known = [plan, key, elsewhere, namedSource(account, "tokenSource"), account.email];
  return {
    signedIn: !isRecord(greeting.account) || known.some((each) => each !== undefined),
    plan: key === undefined && elsewhere === undefined ? plan : undefined,
    paidOtherwise:
      elsewhere !== undefined
        ? `Claude is set up to work through ${elsewhere}, which charges for what it does`
        : key !== undefined
          ? "Claude is set up with an API key, so what it does is paid by the token and not by a plan"
          : undefined,
  };
}

function namedSource(account: Fields, key: string): string | undefined {
  const source = textIn(account, key);
  return source === "none" || source === "" ? undefined : source;
}

export function planIn(usage: Fields, label: string | undefined): PlanReading | undefined {
  const limits = fieldsOf(usage.rate_limits);
  const whole = Object.entries(wholeWindows).flatMap(([id, about]) =>
    windowOf(id, about, fieldsOf(limits[id])),
  );
  const perModel = listIn(limits, "model_scoped").flatMap((scoped) => {
    const window = fieldsOf(scoped);
    const model = textIn(window, "display_name");
    if (model === undefined) return [];
    const id = `seven_day_${model.toLowerCase().replace(/\W+/g, "_")}`;
    return windowOf(id, { label: "Weekly", model }, window);
  });
  const windows = [
    ...new Map([...whole, ...perModel].map((window) => [window.id, window])).values(),
  ];
  if (windows.length === 0) return undefined;
  return { ...(label !== undefined && { label }), windows, readAt: new Date().toISOString() };
}

export function planPushed(info: Fields): PlanReading | undefined {
  const pushed = fieldsOf(info.unifiedWindows);
  const windows = Object.entries(wholeWindows).flatMap(([id, about]) => {
    const { utilization, resetsAt } = fieldsOf(pushed[id]);
    if (typeof utilization !== "number") return [];
    const resets_at = typeof resetsAt === "number" ? resetsAt * 1_000 : undefined;
    return windowOf(id, about, { utilization: Math.round(utilization * 100), resets_at });
  });
  return windows.length === 0 ? undefined : { windows, readAt: new Date().toISOString() };
}

/** The window Claude says is used up, and when it says that one starts again. */
export function limitReachedIn(info: Fields): LimitSaid | undefined {
  if (info.status !== "rejected") return undefined;
  const id = textIn(info, "rateLimitType");
  const resetsAt = numberIn(info, "resetsAt");
  return {
    ...(id !== undefined && { id, ...wholeWindows[id] }),
    ...(resetsAt !== undefined && { resetsAt: new Date(resetsAt * 1_000).toISOString() }),
  };
}

const wholeWindows: Readonly<Record<string, Pick<PlanWindow, "label" | "model">>> = {
  five_hour: { label: "5 hours" },
  seven_day: { label: "Weekly" },
  seven_day_opus: { label: "Weekly", model: "Opus" },
  seven_day_sonnet: { label: "Weekly", model: "Sonnet" },
};

function windowOf(
  id: string,
  about: Pick<PlanWindow, "label" | "model">,
  { utilization, resets_at }: Fields,
): PlanWindow[] {
  if (typeof utilization !== "number") return [];
  const resetsAt = new Date(resets_at as string | number);
  const known = resets_at !== undefined && resets_at !== null && !Number.isNaN(+resetsAt);
  return [
    { id, ...about, usedPercent: utilization, ...(known && { resetsAt: resetsAt.toISOString() }) },
  ];
}

export function usageOf(counted: Fields, paidByPlan: boolean): Usage {
  const cacheRead = numberIn(counted, "cache_read_input_tokens") ?? 0;
  const cacheWritten = numberIn(counted, "cache_creation_input_tokens") ?? 0;
  return {
    inputTokens: numberIn(counted, "input_tokens") ?? 0,
    outputTokens: numberIn(counted, "output_tokens") ?? 0,
    ...(cacheRead > 0 && { cacheReadInputTokens: cacheRead }),
    ...(cacheWritten > 0 && { cacheCreationInputTokens: cacheWritten }),
    ...(paidByPlan && { billed: "plan" as const }),
  };
}

export interface ResultSaid {
  readonly block: Fields;
  readonly about: Fields;
  readonly notRun: boolean;
  readonly command: boolean;
}

export function resultOf({ block, about, notRun, command }: ResultSaid): VendorResult {
  const output = wordsIn(block.content);
  const isError = block.is_error === true;
  if (notRun) return { output, isError, ran: false };
  if (!command) return { output, isError, ran: true };
  const failed = isError ? exitLine.exec(output) : null;
  if (failed !== null) {
    const exitCode = Number(failed[1]);
    const printed = output.slice(failed[0].length);
    return { output: commandResult(printed, exitCode), isError: false, ran: true, exitCode };
  }
  const finished = !isError && about.interrupted !== true && about.backgroundTaskId === undefined;
  return { output, isError, ran: true, ...(finished && { exitCode: 0 }) };
}

const exitLine = /^(?:Error: )?Exit code (\d+)\n?/;

function wordsIn(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(fieldsOf).map(partInWords).join("\n");
}

function partInWords(part: Fields): string {
  const named = part.type === "tool_reference" ? textIn(part, "tool_name") : undefined;
  return textIn(part, "text") ?? named ?? "(picture)";
}

export interface TurnTold {
  readonly stopped: boolean;
  readonly complaint: string | undefined;
  /** Set when Claude marked the turn as stopped by a limit of the plan. */
  readonly limit?: LimitSaid | undefined;
}

export function endingOf(result: Fields, { stopped, complaint, limit }: TurnTold): VendorEnding {
  const cut = (textIn(result, "terminal_reason") ?? "").startsWith("aborted");
  if (stopped || cut) return { outcome: "interrupted" };
  if (result.is_error !== true && complaint === undefined) return { outcome: "completed" };
  const said = listIn(result, "errors").filter(
    (error) => typeof error === "string" && !error.startsWith("[ede_diagnostic]"),
  );
  const why = textIn(result, "result") || said.join(" · ") || complaint || "it gave no reason";
  const hint = asksToSignIn.test(why) ? [signInFirst] : [];
  const words = ["Claude could not finish this turn", withoutAccountDetails(why), ...hint].join(
    " · ",
  );
  const error = limit === undefined ? new Error(words) : new LimitReachedError(words, limit);
  return { outcome: "failed", error };
}

const asksToSignIn = /\/login\b|not logged in/i;

export function taskOutcome(status: unknown): ChildOutcome {
  if (status === "completed") return "completed";
  return status === "stopped" || status === "killed" ? "interrupted" : "failed";
}

export function questionsIn(input: Fields): Question[] {
  return listIn(input, "questions").map((asked, index) => {
    const question = fieldsOf(asked);
    const header = textIn(question, "header");
    return {
      id: questionId(index),
      text: textIn(question, "question") ?? "",
      ...(header !== undefined && header !== "" && { header }),
      choices: listIn(question, "options").map((option) => {
        const detail = textIn(fieldsOf(option), "description");
        return { label: textIn(fieldsOf(option), "label") ?? "", ...(detail && { detail }) };
      }),
      ...(question.multiSelect === true && { many: true }),
      free: true,
    };
  });
}

export function answersFor(input: Fields, answers: QuestionAnswers | undefined): Fields {
  return Object.fromEntries(
    listIn(input, "questions").flatMap((asked, index) => {
      const given = answers?.[questionId(index)] ?? [];
      const question = textIn(fieldsOf(asked), "question");
      return question === undefined || given.length === 0 ? [] : [[question, given.join(", ")]];
    }),
  );
}

function questionId(index: number): string {
  return `question-${index + 1}`;
}
