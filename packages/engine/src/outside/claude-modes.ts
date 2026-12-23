import { type Fields, fieldsOf } from "./fields.ts";
import type { OutsideMode } from "./types.ts";

export const ownSettings = "own";
export const bypass = "bypassPermissions";

export interface ModesKnown {
  readonly startsIn: string | undefined;
  readonly settings: Fields | undefined;
  readonly checksItself: boolean;
}

export function modesOffered({ startsIn, settings, checksItself }: ModesKnown): OutsideMode[] {
  const mayBypass =
    settings !== undefined && !switchedOff(settings, "disableBypassPermissionsMode");
  const mayCheckItself = checksItself && !switchedOff(settings, "disableAutoMode");
  return [
    {
      id: ownSettings,
      label: "Your own settings",
      note: `${startsWith(startsIn)}. A folder's own settings can say otherwise.`,
      starting: true,
    },
    ...programModes.filter(
      ({ id }) => (id !== bypass || mayBypass) && (id !== "auto" || mayCheckItself),
    ),
  ];
}

/** The program's own word for a mode, or nothing when it is to follow the keeper's settings. */
export function modeWanted(mode: string | undefined): string | undefined {
  return programModes.some(({ id }) => id === mode) ? mode : undefined;
}

/** Whether a mode can be chosen here at all: the keeper's own settings, or one of the program's. */
export function hasMode(mode: string): boolean {
  return mode === ownSettings || modeWanted(mode) !== undefined;
}

export function modeArgs(mode: string | undefined): string[] {
  const wanted = modeWanted(mode);
  if (wanted === undefined) return [];
  const allowing = wanted === bypass ? ["--allow-dangerously-skip-permissions"] : [];
  return [...allowing, "--permission-mode", wanted];
}

export function spokenMode(mode: string): string {
  return mode === asking ? "default" : mode;
}

/** The name a mode has in the list that is offered: the program says "default" for asking. */
export function modeOffered(spoken: string): string {
  return spoken === "default" ? asking : spoken;
}

export function modeLabel(mode: string): string {
  const id = modeOffered(mode);
  return programModes.find((known) => known.id === id)?.label ?? mode;
}

const asking = "manual";

const programModes: readonly OutsideMode[] = [
  {
    id: asking,
    label: "Ask before edits",
    note: "Reads by itself and asks before it changes a file or runs a command.",
  },
  {
    id: "acceptEdits",
    label: "Accept edits",
    note: "Changes files in the folder without asking and still asks about other commands.",
  },
  {
    id: "plan",
    label: "Plan mode",
    note: "Looks around, writes a plan and changes nothing until you agree to it.",
  },
  {
    id: "auto",
    label: "Auto mode",
    note: "Works without asking while Claude checks each step itself and stops what looks unsafe.",
  },
  {
    id: bypass,
    label: "Bypass permissions",
    note: "Asks about nothing. Whatever it tries, it does.",
  },
];

function startsWith(mode: string | undefined): string {
  return mode === undefined ? "As you set Claude up" : `As you set Claude up: ${modeLabel(mode)}`;
}

function switchedOff(settings: Fields | undefined, name: string): boolean {
  const effective = fieldsOf(settings?.effective);
  return [effective, fieldsOf(effective.permissions)].some((level) => level[name] === "disable");
}
