import {
  type FetchLike,
  holdsAConversation,
  listedFactsOf,
  looksLikeHtml,
  statusWords,
} from "@keywork/engine";

export interface VerificationRequest {
  endpoint: string;
  headers: Readonly<Record<string, string>>;
  keyCheckPath?: string | undefined;
  fetchFn?: FetchLike | undefined;
  timeoutMs?: number | undefined;
  now?: (() => Date) | undefined;
}

export type VerificationReport =
  | { ok: true; at: string; models: readonly string[]; cannotTalk?: readonly string[] }
  | { ok: false; at: string; reason: string; status?: number };

const defaultTimeoutMs = 10_000;

export async function verifyEndpoint(request: VerificationRequest): Promise<VerificationReport> {
  const at = (request.now ?? (() => new Date()))().toISOString();
  try {
    if (request.keyCheckPath !== undefined) {
      const keyCheck = await answerTo(request, request.keyCheckPath);
      if (!keyCheck.accepted) return { ok: false, at, ...keyCheck.refusal };
    }
    const listing = await answerTo(request, "/models");
    if (!listing.accepted) return { ok: false, at, ...listing.refusal };
    const payload = await listing.response.json().catch(() => undefined);
    const cannotTalk = modelsThatCannotTalk(payload);
    return {
      ok: true,
      at,
      models: modelIds(payload),
      ...(cannotTalk.length > 0 && { cannotTalk }),
    };
  } catch (cause) {
    return { ok: false, at, reason: describeFailure(cause, request.endpoint) };
  }
}

type Answer = { accepted: true; response: Response } | { accepted: false; refusal: Refusal };

interface Refusal {
  reason: string;
  status: number;
}

async function answerTo(request: VerificationRequest, path: string): Promise<Answer> {
  const url = `${request.endpoint}${path}`;
  const response = await (request.fetchFn ?? fetch)(url, {
    method: "GET",
    headers: { accept: "application/json", ...request.headers },
    signal: AbortSignal.timeout(request.timeoutMs ?? defaultTimeoutMs),
  });
  if (response.ok) return { accepted: true, response };
  const reason = `HTTP ${response.status} from ${url}${await excerpt(response)}`;
  return { accepted: false, refusal: { reason, status: response.status } };
}

function modelIds(payload: unknown): string[] {
  return listedModels(payload)
    .map(modelIdOf)
    .filter((id): id is string => typeof id === "string" && id !== "")
    .sort();
}

function modelsThatCannotTalk(payload: unknown): string[] {
  return listedModels(payload)
    .flatMap((entry) => {
      const id = modelIdOf(entry);
      const modalities = listedFactsOf(entry).modalities;
      if (typeof id !== "string" || id === "" || modalities === undefined) return [];
      return holdsAConversation(modalities) ? [] : [id];
    })
    .sort();
}

function listedModels(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (typeof payload !== "object" || payload === null) return [];
  const { data, models } = payload as { data?: unknown; models?: unknown };
  if (Array.isArray(data)) return data;
  return Array.isArray(models) ? models : [];
}

function modelIdOf(entry: unknown): unknown {
  if (typeof entry !== "object" || entry === null) return entry;
  const { id, name } = entry as { id?: unknown; name?: unknown };
  return id ?? name;
}

async function excerpt(response: Response): Promise<string> {
  const text = (await response.text().catch(() => "")).trim();
  if (text === "") return "";
  return `: ${looksLikeHtml(text) ? statusWords(response.status) : text.slice(0, 160)}`;
}

function describeFailure(cause: unknown, endpoint: string): string {
  if (cause instanceof Error && cause.name === "TimeoutError")
    return `no answer from ${endpoint} in time`;
  const message = cause instanceof Error ? cause.message : String(cause);
  return `could not reach ${endpoint}: ${message}`;
}
