import type { SessionEntry } from "../session/entries.ts";
import type { SessionStore } from "../session/store.ts";

export const outsideModeType = "keywork.outside-mode";

/** The mode the keeper chose for one conversation, in the words of the program it was chosen for. */
export interface ChosenMode {
  readonly agent: string;
  readonly mode: string;
}

export async function recordOutsideMode(
  store: SessionStore,
  { agent, mode }: ChosenMode,
): Promise<void> {
  await store.appendCustom(outsideModeType, { agent, mode } satisfies ChosenMode);
}

/**
 * The latest choice anywhere in the log, so taking a turn back never brings an older mode back.
 * It is dropped when the conversation has moved to another program since.
 */
export function outsideModeOf(store: SessionStore, agent?: string): string | undefined {
  const entries = store.entries();
  const at = entries.findLastIndex((entry) => chosenIn(entry) !== undefined);
  const entry = entries[at];
  const chosen = entry === undefined ? undefined : chosenIn(entry);
  if (chosen === undefined || (agent !== undefined && chosen.agent !== agent)) return undefined;
  const onPath = new Set(store.activePath().map(({ id }) => id));
  const moved = entries
    .slice(at + 1)
    .some(
      (each) =>
        each.type === "model_change" && each.provider !== chosen.agent && onPath.has(each.id),
    );
  return moved ? undefined : chosen.mode;
}

/** Tells the keeper once that a mode is not one the program has, however often it is asked for. */
export class ModeNotHad {
  private told: string | undefined;

  constructor(
    private readonly label: string,
    private readonly notice: (text: string) => void,
  ) {}

  say(mode: string): void {
    if (mode === this.told) return;
    this.told = mode;
    this.notice(
      `${this.label} has no mode "${mode}" here, so the mode of this conversation was left as it is.`,
    );
  }
}

function chosenIn(entry: SessionEntry): ChosenMode | undefined {
  if (entry.type !== "custom" || entry.customType !== outsideModeType) return undefined;
  const { agent, mode } = (entry.data ?? {}) as Partial<ChosenMode>;
  return typeof agent === "string" && typeof mode === "string" ? { agent, mode } : undefined;
}
