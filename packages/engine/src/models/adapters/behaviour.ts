import { replyWords } from "../../providers/errors.ts";
import { parseToolArguments } from "../../providers/wire-parts.ts";
import { known, unknownCapability } from "../capabilities/record.ts";
import { type ToolCheckAnswer, undecidedFinding } from "../capabilities/tool-checks.ts";
import type { CapabilityRecord } from "../capabilities/types.ts";
import { coldFirstTokenCeilingMs, spokenDuration } from "../health/timeouts.ts";
import { EndpointUnreachableError, type HttpReply, joinUrl } from "./http.ts";
import { arrayAt, isRecord, objectAt, stringAt } from "./json.ts";
import type { ServerProbe } from "./types.ts";

export type ToolCallProbeOutcome = ToolCheckAnswer;

export const toolCallProbeName = "keywork_probe_ping";

export const toolCheckTokens = 1_024;

export const toolCheckWaitMs = coldFirstTokenCeilingMs + 120_000;

export async function probeToolCalls(
  probe: ServerProbe,
  model: string,
): Promise<ToolCallProbeOutcome> {
  let reply: HttpReply;
  try {
    reply = await probe.http.post(
      joinUrl(probe.root, "/v1/chat/completions"),
      toolCheckRequest(model),
      toolCheckWaitMs,
    );
  } catch (cause) {
    if (!(cause instanceof EndpointUnreachableError)) throw cause;
    return undecided(
      cause.timedOut
        ? `it gave no answer within ${spokenDuration(toolCheckWaitMs)}`
        : "it could not be reached",
    );
  }
  return reply.ok ? answerOf(reply.body) : refusalOf(reply);
}

export function withToolCallProbe(
  record: CapabilityRecord,
  outcome: ToolCallProbeOutcome,
): CapabilityRecord {
  switch (outcome.kind) {
    case "tool_calls":
      return { ...record, tools: known(true, askedInBehaviour) };
    case "content":
      return { ...record, tools: known(false, askedInBehaviour) };
    case "refused":
      return {
        ...record,
        tools: known(false, { source: "rejected-field", field: "tools", status: outcome.status }),
      };
    case "undecided":
      return { ...record, tools: unknownCapability(undecidedFinding(outcome.why)) };
  }
}

export async function oneTokenProbe(probe: ServerProbe, model: string): Promise<boolean> {
  const reply = await probe.http.post(joinUrl(probe.root, "/v1/chat/completions"), {
    model,
    stream: false,
    max_tokens: 1,
    messages: [{ role: "user", content: "ok" }],
  });
  return reply.ok;
}

const askedInBehaviour = { source: "behaviour-probe", probe: "tool_calls" } as const;

function toolCheckRequest(model: string): Record<string, unknown> {
  return {
    model,
    stream: false,
    temperature: 0,
    max_tokens: toolCheckTokens,
    messages: [{ role: "user", content: `Call the ${toolCallProbeName} tool now.` }],
    tools: [
      {
        type: "function",
        function: {
          name: toolCallProbeName,
          description: "Answers ping. Call it when asked.",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
  };
}

function answerOf(body: unknown): ToolCallProbeOutcome {
  const choice = objectAt(arrayAt(body, "choices")[0]);
  const finish = choice.finish_reason;
  if (objectAt(body).error != null || choice.error != null || finish === "error") {
    return undecided("the server reported an error during the check");
  }
  const reportedCall = finish === "tool_calls" || finish === "function_call";
  if (finish !== undefined && finish !== "stop" && !reportedCall) {
    return undecided(interruption(finish));
  }
  const message = objectAt(choice, "message");
  const calls = message.tool_calls ?? [];
  if (!Array.isArray(calls)) return undecided("it sent tool calls in an unreadable format");
  if (calls.length > 0) {
    return calls.every(isProbeCall)
      ? { kind: "tool_calls" }
      : undecided("it did not return a complete call to the test tool");
  }
  if (reportedCall || message.function_call != null) {
    return undecided("it reported a tool call without sending it in tool_calls");
  }
  const words = stringAt(message, "content")?.trim() ?? "";
  if (words !== "") return { kind: "content", text: words };
  return undecided("it answered with neither words nor a tool call");
}

function interruption(finish: unknown): string {
  if (finish === "length") return "the check reached its output limit";
  if (finish === "cancelled" || finish === "canceled") return "the check was cancelled";
  if (finish === "content_filter") return "the server filtered the answer";
  return "the server did not confirm that the answer finished";
}

function isProbeCall(call: unknown): boolean {
  if (!isRecord(call) || (call.type !== undefined && call.type !== "function")) return false;
  if (call.id != null && typeof call.id !== "string") return false;
  const fn = objectAt(call, "function");
  if (fn.name !== toolCallProbeName) return false;
  const args = fn.arguments;
  return args === undefined || (typeof args === "string" && isRecord(parseToolArguments(args)));
}

function refusalOf(reply: HttpReply): ToolCallProbeOutcome {
  if ((reply.status === 400 || reply.status === 422) && refusesTools.test(reply.text)) {
    return { kind: "refused", status: reply.status };
  }
  const answered = `its server answered ${reply.status} "${replyWords(reply.status, reply.text)}"`;
  return undecided(
    reply.status === 404 ? `${answered}, so it may have no model by that name` : answered,
  );
}

const refusesTools = /\btools?\b|tool[_ -]?(?:choice|call)|function[_ -]?call/i;

function undecided(why: string): ToolCallProbeOutcome {
  return { kind: "undecided", why };
}
