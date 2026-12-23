import { longestAnswerChars, type QuestionAnswers } from "@keywork/engine";
import type { AskScope } from "@keywork/shared";
import type { AnswerOutcome, AskVerdict, Denial, DenyReason } from "../asks.ts";
import { surfaceChanged } from "./answers.ts";
import {
  bodyOf,
  fieldsOf,
  type JsonSchema,
  json,
  type RouteFamily,
  type RouteSpec,
} from "./family.ts";

export const askRefusals = {
  "write-once": "write and edit are approved once at a time",
  "nothing-to-remember": "this call has nothing a grant could remember; approve it once",
  "carried-once":
    "this question waited while the engine was stopped; it is answered for this one call, once",
  "no-questions": "this request asks no question, so it takes no answers",
  "unknown-choice":
    "`choice` must be the id of one of this request's `choices`, sent with the verdict that choice has",
} as const;

const askScopes = ["once", "session", "workspace"] as const satisfies readonly AskScope[];
const denyReasons = ["unsafe", "not-now", "other"] as const satisfies readonly DenyReason[];

const maxDenialNoteChars = 1000;
const maxAnswersEach = 100;

const askAnswerBody: JsonSchema = {
  type: "object",
  required: ["verdict"],
  properties: {
    verdict: { type: "string", enum: ["granted", "denied"] },
    scope: { type: "string", enum: [...askScopes], default: "once" },
    reason: { type: "string", enum: [...denyReasons] },
    note: { type: "string", minLength: 1, maxLength: maxDenialNoteChars },
    answers: {
      type: "object",
      description:
        "What the keeper answered, by question id: for each question of the request the `label` of the choice he picked (several when `many`), or his own words where the question takes them. Since contract 1.47.",
      additionalProperties: {
        type: "array",
        minItems: 1,
        maxItems: maxAnswersEach,
        items: { type: "string", minLength: 1, maxLength: longestAnswerChars },
      },
    },
    choice: {
      type: "string",
      minLength: 1,
      description:
        "The `id` of the answer the keeper picked among the request's `choices`, sent with that choice's `verdict`. Left out, the verdict alone answers. Since contract 1.47.",
    },
  },
  additionalProperties: false,
};

const askAnswerShape = `{ verdict: "granted" | "denied", scope?: "once" | "session" | "workspace", reason?: "unsafe" | "not-now" | "other", note?: string, answers?: { [question]: string[] }, choice?: string }`;

export const askRoutes = [
  {
    method: "GET",
    path: "/asks",
    operationId: "listAsks",
    summary:
      "Tool calls waiting on a person: every unanswered `gate.ask`, oldest first. Each carries `rules`, what a `session` or `workspace` answer would record, and for a `write` or `edit` the same `preview` its `gate.ask` carried: `{ path, before, after }`, the file as it is and as the call would leave it. Since contract 1.41 a question outlives the engine stopping: one asked before this server started carries `carried: true` (its turn ended when the engine stopped; nothing of it ran). Answering it once moves the work on: the session's stream gets the `gate.permission` that settles the call, as a live answer would, and a turn that tells the creature the answer, with `origin: { kind: \"answer\", callId, tool, verdict, reason?, note? }`; when granted, that same call with the same arguments runs once without asking; anything else asks as always. Since contract 1.47 a request may ask the keeper something instead of asking for leave: it then carries `questions`, each `{ id, text, header?, choices: [{ label, detail? }], many?, free? }` (`many`: he may pick several; `free`: he may answer in his own words, as he may where there are no choices), and it is granted by answering them. No rule, preset, quiet session or decider ever answers one for him, and a carried one tells the creature the answers in words instead of letting a call through. Since contract 1.47 a request an agent program makes (a creature working through a program such as Codex) may carry `reason`, why it asks, in the program's own words, and `choices`, the answers that program takes for it, in its order and its words: each `{ id, label, note?, verdict }`, with `verdict` `granted` or `denied`. One request may stand for a change of several files: its `arguments` then carry `changes`, one for each file, and its `preview` shows all of them. A carried request has no `choices`: the program that offered them has stopped, so it is a plain yes or no.",
    authenticated: true,
    responses: { "200": "The pending asks." },
  },
  {
    method: "POST",
    path: "/asks/{callId}",
    operationId: "answerAsk",
    summary:
      "Answer a pending ask. The turn resumes with the verdict and reports it as `gate.permission` with `gate: \"user\"` and the `scope` of a grant. `scope` defaults to `once`; `session` records the ask's `rules` for the rest of this session and `workspace` records them for every session of this workspace (see `GET /permissions`). A denial ignores `scope` and may say why with `reason`: `unsafe` (the call should not run), `not-now` (the moment, not the call) or `other`, and in the person's own words with `note` (at most 1000 characters, the free text an `other` answer asks for). Both reach the model in the refused call's result, with a line telling it not to retry the call and not to report it as done, and ride on the `gate.permission` decision and in the journal. A grant ignores `reason` and `note`. Only `bash` and MCP calls can be granted beyond `once`, and a carried question (`carried: true`) only `once`. A grant beyond `once` fires `surface.changed` with `kind: \"permissions\"`. A request that carries `questions` (since contract 1.47) is granted with `answers`: one entry for every question, by its id, each the `label` of a choice or, where the question takes them, the keeper's own words (at most 4000 characters). One left out, or one that is not among the choices, is refused with a sentence and the request stays open. A request that carries `choices` (since contract 1.47) may be answered with `choice`, the `id` of the one the keeper picked, beside that choice's `verdict`: the program is sent exactly that answer, so one that allows more than this once is remembered by the program and not by the engine, and `scope` stays the engine's own memory. Without `choice` the verdict answers this one request, as ever. A `note` with a denial reaches the program as the keeper wrote it, unless the choice ends the turn. The answers go back to the creature, and ride on the `gate.permission` decision, on the `origin` of the turn that carries a carried one on, and in the journal. A denial ignores `answers`.",
    authenticated: true,
    requestBody: askAnswerBody,
    responses: {
      "200": "The ask was settled.",
      "400": `The body is not \`${askAnswerShape}\`, or the call cannot be granted beyond \`once\` (\`write\` and \`edit\` never can, nor a command with no part to remember, nor a question carried through a stop), or \`answers\` do not answer what the request asks: \`{ error, question }\` then names the question by its id, and \`answers\` to a request that asks nothing is refused too, as is a \`choice\` the request does not offer or one sent with the other verdict.`,
      "404": "No ask with that callId is pending.",
      "409": "That ask was already answered or timed out.",
    },
  },
] as const satisfies readonly RouteSpec[];

export const askFamily = {
  routes: askRoutes,
  handlers: ({ host, log }) => ({
    listAsks: async () => json(200, { asks: await host.asks() }),
    answerAsk: async (request, { callId }) => {
      const answer = askAnswerOf(await bodyOf(request));
      if (answer === undefined) {
        return json(400, { error: `the body must be ${askAnswerShape}` });
      }
      const outcome = await host.answerAsk(
        callId ?? "",
        answer.verdict,
        answer.scope,
        answer.denial,
        answer.answers,
        answer.choice,
      );
      if (outcome !== "settled") return refusalOf(outcome);
      if (recordsGrant(answer)) surfaceChanged(log, "permissions");
      return json(200, { callId, settled: true });
    },
  }),
} satisfies RouteFamily<typeof askRoutes>;

interface AskAnswer {
  verdict: AskVerdict;
  scope: AskScope;
  denial: Denial;
  answers: QuestionAnswers | undefined;
  choice: string | undefined;
}

function askAnswerOf(body: unknown): AskAnswer | undefined {
  const fields = fieldsOf<{
    verdict: unknown;
    scope: unknown;
    reason: unknown;
    note: unknown;
    answers: unknown;
    choice: unknown;
  }>(body);
  const verdict = fields?.verdict;
  const scope = fields?.scope ?? "once";
  if (verdict !== "granted" && verdict !== "denied") return undefined;
  if (!isAskScope(scope)) return undefined;
  const denial = denialOf(fields?.reason, fields?.note);
  const { answers, choice } = fields ?? {};
  if (denial === undefined || (answers !== undefined && !isAnswers(answers))) return undefined;
  if (choice !== undefined && (typeof choice !== "string" || choice === "")) return undefined;
  return { verdict, scope, denial, answers, choice };
}

function isAnswers(value: unknown): value is QuestionAnswers {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(
    (given) =>
      Array.isArray(given) &&
      given.length <= maxAnswersEach &&
      given.every((answer) => typeof answer === "string"),
  );
}

function denialOf(reason: unknown, note: unknown): Denial | undefined {
  if (reason !== undefined && !isDenyReason(reason)) return undefined;
  if (note !== undefined && !isDenialNote(note)) return undefined;
  return {
    ...(reason !== undefined && { reason }),
    ...(note !== undefined && { note: note.trim() }),
  };
}

function isDenyReason(reason: unknown): reason is DenyReason {
  return (denyReasons as readonly unknown[]).includes(reason);
}

function isDenialNote(note: unknown): note is string {
  return typeof note === "string" && note.trim() !== "" && note.length <= maxDenialNoteChars;
}

function recordsGrant({ verdict, scope }: AskAnswer): boolean {
  return verdict === "granted" && scope !== "once";
}

function isAskScope(scope: unknown): scope is AskScope {
  return (askScopes as readonly unknown[]).includes(scope);
}

function refusalOf(outcome: Exclude<AnswerOutcome, "settled">): Response {
  if (typeof outcome === "object") return json(400, outcome);
  switch (outcome) {
    case "missing":
      return json(404, { error: "no ask with that callId is pending" });
    case "already-settled":
      return json(409, { error: "that ask was already answered or timed out" });
    case "write-once":
    case "nothing-to-remember":
    case "carried-once":
    case "no-questions":
    case "unknown-choice":
      return json(400, { error: askRefusals[outcome] });
  }
}
