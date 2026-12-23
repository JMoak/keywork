import { relative, resolve } from "node:path";
import { layeredPolicy, trustedReadRules } from "@keywork/shared";
import type { GatedTool } from "../agent.ts";
import type { ToolCallPart } from "../messages.ts";
import type { ToolScope } from "../tools/confine.ts";
import { type Edited, filePreview, previewOf, shownPath } from "../tools/preview.ts";
import type { ToolPreview } from "../tools.ts";
import type { VendorCall } from "./dialect.ts";
import { fieldsOf, textIn } from "./fields.ts";
import { type Hunk, hunksOf, patched } from "./patch.ts";
import type { Question, QuestionAnswers } from "./types.ts";

export interface OutsidePlace {
  readonly scope: ToolScope;
}

export interface VendorFileChange {
  readonly path: string;
  readonly kind: "add" | "update" | "delete";
  readonly diff: string;
  readonly movedTo?: string | undefined;
}

export function commandCall(
  id: string,
  { command, cwd, onlyReads }: { command: string; cwd: string; onlyReads: boolean },
  place: OutsidePlace,
): VendorCall {
  const inner = withoutShell(command);
  return {
    id,
    name: "bash",
    arguments: { command: fromFolder(inner, cwd, place.scope.cwd) },
    changes: true,
    onlyReads: onlyReads || readsByRule(inner),
  };
}

export function fileCalls(
  id: string,
  changes: readonly VendorFileChange[],
  place: OutsidePlace,
): VendorCall[] {
  return changes.map((change, index) => ({
    id: changes.length === 1 ? id : `${id}.${index + 1}`,
    ...writtenOrEdited(change, place),
    changes: true,
  }));
}

export function serverCall(id: string, { server, tool, args, onlyReads }: ServerTool): VendorCall {
  return { id, name: `${server}__${tool}`, arguments: args ?? {}, changes: !onlyReads };
}

export interface ServerTool {
  readonly server: string;
  readonly tool: string;
  readonly args: unknown;
  readonly onlyReads: boolean;
}

export function gatedTool(call: VendorCall): GatedTool {
  return {
    mutates: call.changes,
    ...(call.preview !== undefined && { preview: call.preview }),
  };
}

/** One request for several steps, told as one: the keeper sees all of it and answers once. */
export function gatedTogether(callId: string, steps: readonly GatedStep[]): GatedStep {
  const pathOf = ({ part }: GatedStep) => textIn(fieldsOf(part.arguments), "path") ?? part.name;
  const names = new Set(steps.map(({ part }) => part.name));
  const [only] = names;
  return {
    part: {
      type: "tool-call",
      callId,
      name: names.size === 1 && only !== undefined ? only : "edit",
      arguments: {
        path: steps.map(pathOf).join(", "),
        changes: steps.map(({ part }) => ({ tool: part.name, ...fieldsOf(part.arguments) })),
      },
    },
    tool: {
      mutates: true,
      preview: async () => {
        const shown = await Promise.all(
          steps.map(({ tool, part }) => tool.preview?.(part.arguments)),
        );
        return previewedTogether(steps.map((step, index) => [pathOf(step), shown[index]]));
      },
    },
  };
}

export interface GatedStep {
  readonly part: ToolCallPart;
  readonly tool: GatedTool;
}

export function questionTool(): GatedTool {
  return { alwaysAsks: () => true };
}

export function answersInWords(
  questions: readonly Question[],
  answers: QuestionAnswers | undefined,
): string {
  return questions
    .map(({ id, text }) => `${text}\n${answers?.[id]?.join(", ") || "(no answer)"}`)
    .join("\n\n");
}

export function withoutShell(command: string): string {
  const words = shellWords(command);
  if (words === undefined || words.length !== 3) return command;
  const [program = "", flag = "", inner = ""] = words;
  return knownShell.test(program) && shellFlags.has(flag.toLowerCase()) ? inner : command;
}

const knownShell = /(?:^|[\\/])(?:powershell|pwsh|bash|zsh|sh)(?:\.exe)?$/i;
const shellFlags = new Set(["-command", "-c", "-lc"]);
const betweenHunks = "\n…\n";

const readRules = layeredPolicy([{ origin: "trusted", rules: trustedReadRules }]);

function readsByRule(command: string): boolean {
  return readRules("bash", { command })?.effect === "allow";
}

function fromFolder(command: string, cwd: string, home: string): string {
  const inside = relative(home, resolve(home, cwd));
  return inside === "" ? command : `cd "${inside.replaceAll("\\", "/")}" && ${command}`;
}

function writtenOrEdited(
  change: VendorFileChange,
  place: OutsidePlace,
): Pick<VendorCall, "name" | "arguments" | "preview"> {
  const path = shownPath(place.scope, resolve(place.scope.cwd, change.path));
  const previewing = (edited: Edited) => () => previewIn(place, change.path, edited);
  switch (change.kind) {
    case "add":
      return {
        name: "write",
        arguments: { path, content: change.diff },
        preview: previewing(() => change.diff),
      };
    case "delete":
      return {
        name: "edit",
        arguments: { path, oldText: change.diff, newText: "", deletes: true },
        preview: previewing(() => ""),
      };
    case "update":
      return edited(change, path, place);
  }
}

function edited(
  { path: target, diff, movedTo }: VendorFileChange,
  path: string,
  place: OutsidePlace,
): Pick<VendorCall, "name" | "arguments" | "preview"> {
  const hunks = hunksOf(diff);
  const oldText = joined(hunks, ({ before }) => before);
  const newText = joined(hunks, ({ after }) => after);
  return {
    name: "edit",
    arguments: {
      path,
      oldText,
      newText,
      ...(movedTo !== undefined && {
        movedTo: shownPath(place.scope, resolve(place.scope.cwd, movedTo)),
      }),
    },
    preview: async () => {
      const whole = await previewIn(place, target, (before) =>
        before === null ? undefined : patched(before, hunks),
      );
      return whole ?? previewOf(path, oldText, newText);
    },
  };
}

function joined(hunks: readonly Hunk[], side: (hunk: Hunk) => readonly string[]): string {
  return hunks.map((hunk) => side(hunk).join("\n")).join(betweenHunks);
}

function previewedTogether(
  files: readonly (readonly [path: string, shown: ToolPreview | undefined])[],
): ToolPreview {
  const side = (contentOf: (shown: ToolPreview) => string | null) =>
    files
      .map(([path, shown]) => {
        const content = shown === undefined ? notShown : contentOf(shown);
        return content === null ? `${path}:` : `${path}:\n${content}`;
      })
      .join("\n\n");
  const allNew = files.every(([, shown]) => shown?.before === null);
  return {
    path: files.map(([path]) => path).join(", "),
    before: allNew ? null : side(({ before }) => before),
    after: side(({ after }) => after),
  };
}

const notShown = "(this file cannot be shown here)";

function previewIn(
  { scope }: OutsidePlace,
  path: string,
  edited: Edited,
): Promise<ToolPreview | undefined> {
  return filePreview(scope, resolve(scope.cwd, path), edited);
}

function shellWords(command: string): string[] | undefined {
  const words: string[] = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] ?? "";
    const next = command[index + 1] ?? "";
    if (quote === "" && /\s/.test(character)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else if (quote === "" && (character === "'" || character === '"')) {
      quote = character;
      started = true;
    } else if (character === quote) {
      quote = "";
    } else if (character === "\\" && quote !== "'" && escapes(next, quote)) {
      word += next;
      started = true;
      index += 1;
    } else {
      word += character;
      started = true;
    }
  }
  if (quote !== "") return undefined;
  return started ? [...words, word] : words;
}

function escapes(next: string, quote: string): boolean {
  return quote === "" ? next !== "" : /["\\$`]/.test(next);
}
