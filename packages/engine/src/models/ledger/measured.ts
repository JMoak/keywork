import type { Usage } from "../../messages.ts";
import { decodeRate, type ServerTiming } from "./normalize.ts";
import type { MeasuredTiming, NormalizedUsage } from "./types.ts";
import { toKeyworkUsage } from "./usage.ts";

export interface TurnMeasurement {
  usage: NormalizedUsage | null;
  servedModel: string | null;
}

export function measuredUsage(measurement: TurnMeasurement): Usage {
  const usage = toKeyworkUsage(measurement.usage);
  measurements.set(usage, measurement);
  return usage;
}

export function turnMeasurementOf(usage: Usage): TurnMeasurement | undefined {
  return measurements.get(usage);
}

export class ReplyWatch {
  private readonly startedAt: number;
  private firstAt: number | undefined;

  constructor(
    private readonly onUsage: ((usage: Usage) => void) | undefined,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  firstToken(): void {
    this.firstAt ??= this.now();
  }

  usageKnown(usage: Usage): void {
    this.onUsage?.(usage);
  }

  finished(usage: Usage): Usage {
    const timed = { ...usage };
    timings.set(timed, {
      ...(this.firstAt !== undefined && { msTtft: this.firstAt - this.startedAt }),
      msTotal: this.now() - this.startedAt,
    });
    return timed;
  }
}

export function replyTimingOf(usage: Usage): ServerTiming {
  const timing = timings.get(usage);
  const msTtft = timing?.msTtft ?? null;
  const msTotal = timing?.msTotal ?? null;
  return { msTtft, msTotal, tokS: decodeRate(usage.outputTokens, msTtft, msTotal) };
}

const measurements = new WeakMap<Usage, TurnMeasurement>();

const timings = new WeakMap<Usage, MeasuredTiming>();
