import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { countOccurrences, toUnixEol } from "@keywork/shared";
import { delegateToolName } from "../delegation.ts";
import { filePreview, previewOf, shownPath } from "../tools/preview.ts";
import type { ToolPreview } from "../tools.ts";
import type { VendorCall } from "./dialect.ts";
import { type Fields, fieldsOf, listIn, textIn } from "./fields.ts";
import { commandCall, type OutsidePlace, serverCall } from "./tools.ts";

export interface ToolUse {
  readonly id: string;
  readonly name: string;
  readonly input: Fields;
}

export function callOf({ id, name, input }: ToolUse, place: OutsidePlace): VendorCall {
  const step = (called: string, args: Fields, changes = false): VendorCall => ({
    id,
    name: called,
    arguments: withoutGaps(args),
    changes,
  });
  const path = (key: string) => pathIn(input, key, place);
  switch (name) {
    case "Bash":
    case "PowerShell":
      return commandCall(
        id,
        { command: textIn(input, "command") ?? "", cwd: place.scope.cwd, onlyReads: false },
        place,
      );
    case "Write":
      return {
        ...step("write", { path: path("file_path"), content: input.content }, true),
        preview: () => written(input, place),
      };
    case "Edit":
      return {
        ...step("edit", { path: path("file_path"), ...replacementIn(input) }, true),
        preview: () => edited(input, place),
      };
    case "NotebookEdit":
      return {
        ...step("edit", { path: path("notebook_path"), ...cellIn(input) }, true),
        preview: () => cellEdited(input, place),
      };
    case "Read":
      return step("read", { ...without(input, "file_path"), path: path("file_path") });
    case "Glob":
    case "Grep":
      return step(name.toLowerCase(), { ...input, path: path("path") });
    default:
      break;
  }
  if (isHelper(name)) {
    const { description: title, prompt, subagent_type: agent } = input;
    return step(delegateToolName, { title, prompt, agent });
  }
  const served = /^mcp__(.+?)__(.+)$/.exec(name);
  if (served !== null) {
    const [, server = "", tool = ""] = served;
    return serverCall(id, { server, tool, args: input, onlyReads: false });
  }
  return step(inWords(name), input, !changesNothing.has(name));
}

export function isHelper(name: string): boolean {
  return name === "Task" || name === "Agent";
}

export function isCommand(name: string): boolean {
  return name === "Bash" || name === "PowerShell";
}

const changesNothing: ReadonlySet<string> = new Set([
  "BashOutput",
  "CronList",
  "EnterPlanMode",
  "LSP",
  "ListAgents",
  "ListMcpResourcesTool",
  "McpTaskCheck",
  "ReadMcpResourceTool",
  "ReportFindings",
  "Skill",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskOutput",
  "TaskUpdate",
  "TodoWrite",
  "ToolSearch",
  "WebFetch",
  "WebSearch",
]);

function inWords(name: string): string {
  return name.replace(/(?<=[a-z\d])(?=[A-Z])/g, "_").toLowerCase();
}

function pathIn(input: Fields, key: string, { scope }: OutsidePlace): string | undefined {
  const path = textIn(input, key);
  return path === undefined ? undefined : shownPath(scope, resolve(scope.cwd, path));
}

function without(input: Fields, key: string): Fields {
  const { [key]: _left, ...rest } = input;
  return rest;
}

function withoutGaps(args: Fields): Fields {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
}

function replacementIn(input: Fields): Fields {
  return {
    oldText: textIn(input, "old_string") ?? "",
    newText: textIn(input, "new_string") ?? "",
    ...(input.replace_all === true && { replaceAll: true }),
  };
}

function written(input: Fields, { scope }: OutsidePlace): Promise<ToolPreview | undefined> {
  const target = resolve(scope.cwd, textIn(input, "file_path") ?? "");
  return filePreview(scope, target, () => textIn(input, "content") ?? "");
}

async function edited(input: Fields, { scope }: OutsidePlace): Promise<ToolPreview | undefined> {
  const { oldText, newText, replaceAll } = replacementIn(input) as {
    oldText: string;
    newText: string;
    replaceAll?: true;
  };
  const target = resolve(scope.cwd, textIn(input, "file_path") ?? "");
  const whole = await filePreview(scope, target, (before) =>
    before === null && oldText === ""
      ? newText
      : replacedIn(before ?? "", oldText, newText, replaceAll === true),
  );
  return whole ?? previewOf(shownPath(scope, target), oldText, newText);
}

function replacedIn(
  raw: string,
  oldText: string,
  newText: string,
  everywhere: boolean,
): string | undefined {
  const content = toUnixEol(raw);
  const search = toUnixEol(oldText);
  if (search === "" || countOccurrences(content, search) === 0) return undefined;
  const replacement = toUnixEol(newText);
  const after = everywhere
    ? content.replaceAll(search, () => replacement)
    : content.replace(search, () => replacement);
  return raw.includes("\r\n") ? after.replaceAll("\n", "\r\n") : after;
}

function cellIn(input: Fields): Fields {
  return {
    cell: textIn(input, "cell_id"),
    newText: textIn(input, "new_source") ?? "",
    ...(input.edit_mode === "insert" && { inserts: true }),
    ...(input.edit_mode === "delete" && { deletes: true }),
  };
}

async function cellEdited(
  input: Fields,
  { scope }: OutsidePlace,
): Promise<ToolPreview | undefined> {
  const target = resolve(scope.cwd, textIn(input, "notebook_path") ?? "");
  const before = input.edit_mode === "insert" ? "" : await cellSource(target, input);
  const after = input.edit_mode === "delete" ? "" : (textIn(input, "new_source") ?? "");
  return previewOf(shownPath(scope, target), before, after);
}

async function cellSource(notebook: string, input: Fields): Promise<string> {
  const wanted = textIn(input, "cell_id");
  const cells = listIn(fieldsOf(JSON.parse(await readFile(notebook, "utf8"))), "cells");
  const cell = cells
    .map(fieldsOf)
    .find(({ id }, index) => id === wanted || `cell-${index}` === wanted);
  const source = cell?.source;
  return Array.isArray(source) ? source.join("") : typeof source === "string" ? source : "";
}
