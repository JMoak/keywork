import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isAskableHost, type ReachAnswers } from "./egress.ts";
import type { RefusedConnection } from "./substrate.ts";

export interface ReachAnswer {
  readonly host: string;
  readonly sends: boolean;
  readonly allowed: boolean;
  readonly at: string;
  readonly rules: readonly string[];
}

export interface AskedCall {
  readonly tool: string;
  readonly arguments: unknown;
}

export interface AskedBy {
  readonly session?: string | undefined;
  readonly request?: string | undefined;
  readonly call?: AskedCall | undefined;
}

export interface ReachAsk extends AskedBy {
  readonly host: string;
  readonly sends: boolean;
  readonly since: string;
  readonly reason: string;
}

export interface ReachState {
  readonly answers: readonly ReachAnswer[];
  readonly asking: readonly ReachAsk[];
  readonly seen: Readonly<Record<string, number>> | null;
  readonly told: readonly string[];
}

export interface ReachNoticed {
  readonly state: ReachState;
  readonly raised: readonly ReachAsk[];
  readonly notices: readonly string[];
}

export const reachFile = "reach.json";

export const emptyReach: ReachState = { answers: [], asking: [], seen: null, told: [] };

const reachSchema = z.object({
  answers: z.array(
    z.object({
      host: z.string(),
      sends: z.boolean(),
      allowed: z.boolean(),
      at: z.string(),
      rules: z.array(z.string()).default([]),
    }),
  ),
  asking: z.array(
    z.object({
      host: z.string(),
      sends: z.boolean(),
      since: z.string(),
      reason: z.string(),
      session: z.string().optional(),
      request: z.string().optional(),
      call: z.object({ tool: z.string(), arguments: z.unknown() }).optional(),
    }),
  ),
  seen: z.record(z.string(), z.number()).nullable(),
  told: z.array(z.string()).default([]),
});

export async function readReach(dir: string): Promise<ReachState> {
  const text = await readFile(join(dir, reachFile), "utf8").catch(() => "");
  if (text === "") return emptyReach;
  const parsed = reachSchema.safeParse(JSON.parse(text));
  return parsed.success ? parsed.data : emptyReach;
}

export async function writeReach(dir: string, state: ReachState): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, reachFile), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function answersOf(state: ReachState): ReachAnswers {
  const allowed = state.answers.filter((answer) => answer.allowed);
  return {
    reads: allowed.filter((answer) => !answer.sends).map((answer) => answer.host),
    sends: allowed.filter((answer) => answer.sends).map((answer) => answer.host),
  };
}

export function seenNow(state: ReachState, connections: readonly RefusedConnection[]): ReachState {
  return { ...state, seen: Object.fromEntries(connections.map((row) => [row.host, row.count])) };
}

export function noticedRefusals(
  state: ReachState,
  connections: readonly RefusedConnection[],
  readable: (host: string) => boolean,
  at: string,
  asked: AskedBy = {},
): ReachNoticed {
  if (state.seen === null) return { state: seenNow(state, connections), raised: [], notices: [] };
  const seen = state.seen;
  const asking = [...state.asking];
  const raised: ReachAsk[] = [];
  const notices: string[] = [];
  const handled = new Set<string>();
  for (const row of connections) {
    if (row.count <= (seen[row.host] ?? 0)) continue;
    const { host, port } = hostAndPort(row.host);
    if (!isAskableHost(host) || (port !== 80 && port !== 443) || /udp/i.test(row.reason)) continue;
    const sends = readable(host);
    if (handled.has(`${host} ${sends}`)) continue;
    handled.add(`${host} ${sends}`);
    const answered = state.answers.find((answer) => answer.host === host && answer.sends === sends);
    if (answered !== undefined && !answered.allowed) {
      notices.push(keptRefused(host, sends));
      continue;
    }
    const waiting = asking.find((ask) => ask.host === host && ask.sends === sends);
    if (waiting !== undefined) {
      asking[asking.indexOf(waiting)] = askedAgain(waiting, asked);
      notices.push(stillAsked(host, sends));
      continue;
    }
    const ask: ReachAsk = { host, sends, since: at, reason: row.reason, ...askedBy(asked) };
    asking.push(ask);
    raised.push(ask);
    notices.push(askedNow(host, sends));
  }
  return { state: { ...seenNow(state, connections), asking }, raised, notices };
}

function askedAgain(ask: ReachAsk, asked: AskedBy): ReachAsk {
  const { session: _session, request: _request, call: _call, ...question } = ask;
  return { ...question, ...askedBy(asked) };
}

function askedBy({ session, request, call }: AskedBy): AskedBy {
  return {
    ...(session !== undefined && { session }),
    ...(request !== undefined && { request }),
    ...(call !== undefined && { call }),
  };
}

export function answered(
  state: ReachState,
  ask: Pick<ReachAsk, "host" | "sends">,
  allowed: boolean,
  at: string,
): ReachState {
  const others = state.answers.filter(
    (answer) => !(answer.host === ask.host && answer.sends === ask.sends),
  );
  return {
    ...state,
    answers: [...others, { host: ask.host, sends: ask.sends, allowed, at, rules: [] }],
    asking: state.asking.filter((each) => !(each.host === ask.host && each.sends === ask.sends)),
    told: [...state.told, toldAfter(ask.host, ask.sends, allowed)],
  };
}

export function forgotten(state: ReachState, host: string, sendingOnly: boolean): ReachState {
  const keep = (each: { host: string; sends: boolean }) =>
    each.host !== host || (sendingOnly && !each.sends);
  return { ...state, answers: state.answers.filter(keep), asking: state.asking.filter(keep) };
}

export function withRules(
  state: ReachState,
  rules: Readonly<Record<string, readonly string[]>>,
): ReachState {
  return {
    ...state,
    answers: state.answers.map((answer) => ({
      ...answer,
      rules: answer.allowed ? [...(rules[answer.host] ?? [])] : [],
    })),
  };
}

function hostAndPort(target: string): { host: string; port: number | undefined } {
  const found = /^(.*):(\d+)$/.exec(target);
  return found === null
    ? { host: target.toLowerCase(), port: undefined }
    : { host: (found[1] ?? "").toLowerCase(), port: Number(found[2]) };
}

function askedNow(host: string, sends: boolean): string {
  return sends
    ? `the workshop refused sending to ${host}, where you may only read · the keeper has been asked whether you may send there too · go on with other work or wait; his answer comes at the start of a later tool result`
    : `the workshop refused ${host}, which you may not reach yet · the keeper has been asked whether you may read from it · go on with other work or wait; his answer comes at the start of a later tool result`;
}

function stillAsked(host: string, sends: boolean): string {
  return `${sends ? "sending to " : ""}${host} was refused again · the keeper has not answered about it yet`;
}

function keptRefused(host: string, sends: boolean): string {
  return `${sends ? "sending to " : ""}${host} stays refused: the keeper said so · do not try it again`;
}

function toldAfter(host: string, sends: boolean, allowed: boolean): string {
  if (!allowed)
    return `the keeper kept ${sends ? "sending to " : ""}${host} refused · do not try it again`;
  return sends
    ? `the keeper let you send to ${host} too, from now on · try it again`
    : `the keeper let you read from ${host} from now on · try it again`;
}
