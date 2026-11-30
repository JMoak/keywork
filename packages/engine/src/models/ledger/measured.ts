import type { Usage } from "../../messages.ts";
import type { NormalizedUsage } from "./types.ts";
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

const measurements = new WeakMap<Usage, TurnMeasurement>();
