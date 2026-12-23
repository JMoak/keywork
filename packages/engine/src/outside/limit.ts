import { formatWallClock } from "../routines/zone.ts";
import type { PlanReading, PlanWindow } from "./types.ts";

/** What a program itself said of the limit it ran into: as much of that window as it named. */
export type LimitSaid = Partial<Pick<PlanWindow, "id" | "label" | "model" | "resetsAt">>;

/** A turn that failed because a limit of the keeper's plan was reached, by the program's own mark. */
export class LimitReachedError extends Error {
  constructor(
    message: string,
    readonly said: LimitSaid = {},
  ) {
    super(message);
    this.name = "LimitReachedError";
  }
}

export interface Moment {
  readonly now: number;
  readonly zone: string;
}

/**
 * When the limit starts again, in words: by the program's own word for it, else by the window of the
 * plan that is full. Of several full windows it is the last to start again, since work waits for all
 * of them. Nothing when neither says.
 */
export function limitEnd(
  said: LimitSaid,
  plan: PlanReading | undefined,
  { now, zone }: Moment,
): string | undefined {
  const window = endingWindow(said, plan?.windows ?? [], now);
  if (window?.resetsAt === undefined) return undefined;
  const named = [window.label, window.model].filter((part) => part !== undefined).join(", ");
  const which = named === "" ? "That limit" : `That limit (${named})`;
  return `${which} starts again at ${formatWallClock(Date.parse(window.resetsAt), zone)}`;
}

function endingWindow(
  said: LimitSaid,
  windows: readonly PlanWindow[],
  now: number,
): LimitSaid | undefined {
  const startsAt = ({ resetsAt }: LimitSaid) =>
    resetsAt === undefined ? Number.NaN : Date.parse(resetsAt);
  const ahead = (window: LimitSaid) => startsAt(window) > now;
  const named = windows.find(({ id }) => id === said.id);
  if (ahead(said)) return { ...named, ...said };
  const full = named === undefined ? windows.filter(isFull) : [named];
  return full
    .filter(ahead)
    .sort((one, other) => startsAt(one) - startsAt(other))
    .at(-1);
}

function isFull({ usedPercent }: PlanWindow): boolean {
  return usedPercent >= 100;
}
