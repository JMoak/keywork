import type { Provider, TurnDelta } from "../../provider.ts";

export interface TimeoutPolicy {
  connectMs: number;
  firstTokenMs: number;
  idleMs: number;
  totalMs: number;
}

export interface LoadProfile {
  resident: boolean | null;
  parametersB: number | null;
}

export type TimeoutPhase = "first-token" | "idle" | "total";

export interface TimedAsk {
  server: string;
  model: string;
}

export class StreamTimeoutError extends Error {
  readonly transient = true;

  constructor(
    readonly phase: TimeoutPhase,
    readonly afterMs: number,
    asked?: TimedAsk,
  ) {
    super(timeoutSentence(phase, afterMs, asked));
    this.name = "StreamTimeoutError";
  }
}

export const connectTimeoutMs = 5_000;
export const warmFirstTokenMs = 30_000;
export const coldFirstTokenCeilingMs = 180_000;
export const coldFirstTokenMsPerBillion = 1_500;
export const idleTimeoutMs = 300_000;
export const generationBudgetMs = 900_000;

export function timeoutsFor(load: LoadProfile): TimeoutPolicy {
  const firstTokenMs = load.resident === true ? warmFirstTokenMs : coldFirstToken(load.parametersB);
  return {
    connectMs: connectTimeoutMs,
    firstTokenMs,
    idleMs: idleTimeoutMs,
    totalMs: firstTokenMs + generationBudgetMs,
  };
}

export function parametersInBillions(size: string | null): number | null {
  const match = size === null ? null : /^\s*(\d+(?:\.\d+)?)\s*([BM])/i.exec(size);
  if (match === null) return null;
  const amount = Number(match[1]);
  return match[2]?.toUpperCase() === "M" ? amount / 1000 : amount;
}

export function withStreamTimeouts(provider: Provider, policy: TimeoutPolicy): Provider {
  return {
    name: provider.name,
    modelId: provider.modelId,
    capabilities: provider.capabilities,
    stream: (request) =>
      withinTimeLimits<TurnDelta>(
        (signal) => provider.stream({ ...request, signal }),
        policy,
        request.signal,
      ),
  };
}

export async function* withinTimeLimits<T>(
  open: (signal: AbortSignal) => AsyncIterable<T>,
  policy: TimeoutPolicy,
  outer?: AbortSignal,
  asked?: TimedAsk,
): AsyncGenerator<T> {
  const controller = new AbortController();
  const signal =
    outer === undefined ? controller.signal : AbortSignal.any([outer, controller.signal]);
  const iterator = open(signal)[Symbol.asyncIterator]();
  const deadline = Date.now() + policy.totalMs;
  let waitingFor: TimeoutPhase = "first-token";
  try {
    while (true) {
      const budget = waitingFor === "first-token" ? policy.firstTokenMs : policy.idleMs;
      const remaining = deadline - Date.now();
      const phase = remaining < budget ? "total" : waitingFor;
      const next = await within(iterator.next(), Math.min(budget, remaining), () => {
        controller.abort();
        return new StreamTimeoutError(phase, phase === "total" ? policy.totalMs : budget, asked);
      });
      if (next.done === true) return;
      waitingFor = "idle";
      yield next.value;
    }
  } finally {
    void iterator.return?.()?.catch(() => undefined);
  }
}

export function spokenDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return counted(ms / 60_000, "minute");
  if (ms >= 1_000 && ms % 1_000 === 0) return counted(ms / 1_000, "second");
  return `${ms} ms`;
}

function counted(amount: number, unit: string): string {
  return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

function timeoutSentence(
  phase: TimeoutPhase,
  afterMs: number,
  asked: TimedAsk | undefined,
): string {
  const server = asked?.server ?? "the model server";
  const reply = asked === undefined ? "the reply" : `${asked.model}'s reply`;
  const waited = spokenDuration(afterMs);
  switch (phase) {
    case "first-token":
      return `${server} was asked for ${reply} and sent nothing for ${waited}, so the turn stopped; if it is still loading the model, try again in a minute.`;
    case "idle":
      return `${server} went quiet for ${waited} partway through ${reply}, so the turn stopped there; send the message again to carry on.`;
    case "total":
      return `${server} was still sending ${reply} after ${waited}, so the turn stopped there; ask for less at a time.`;
  }
}

function coldFirstToken(parametersB: number | null): number {
  if (parametersB === null) return coldFirstTokenCeilingMs;
  const scaled = parametersB * coldFirstTokenMsPerBillion;
  return Math.min(coldFirstTokenCeilingMs, Math.max(warmFirstTokenMs, scaled));
}

function within<T>(pending: Promise<T>, ms: number, timedOut: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(timedOut()), Math.max(0, ms));
    pending.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (cause: unknown) => {
        clearTimeout(timer);
        reject(cause);
      },
    );
  });
}
