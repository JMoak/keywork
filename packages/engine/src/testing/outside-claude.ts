import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProgramCommand } from "../outside/program.ts";
import { installOutsideProgram } from "./index.ts";
import type { ClaudeScript } from "./outside-claude-script.ts";

export type { ClaudeScript, ClaudeStep, ClaudeTool } from "./outside-claude-script.ts";

export interface ClaudeShim {
  readonly searchPath: string;
  readonly command: ProgramCommand;
  readonly pids: () => readonly number[];
  readonly heard: () => readonly ClaudeLine[];
  readonly starts: () => readonly ClaudeStart[];
  readonly turns: () => number;
  readonly play: (script: ClaudeScript) => void;
}

export type ClaudeLine = Readonly<Record<string, unknown>> & {
  readonly type: string;
  readonly request?: Readonly<Record<string, unknown>>;
  readonly response?: Readonly<Record<string, unknown>>;
  readonly message?: { readonly content: readonly Readonly<Record<string, unknown>>[] };
};

export interface ClaudeStart {
  readonly args: readonly string[];
  readonly appended?: string;
  readonly named: readonly string[];
}

export function installClaude(dir: string, script: ClaudeScript): ClaudeShim {
  const { command, searchPath, pids } = installOutsideProgram(dir, "claude", { turns: [] });
  const fixture = new URL("./outside-claude-fixture.ts", import.meta.url).href;
  writeFileSync(
    join(dir, "claude.mjs"),
    `process.argv.splice(2, 0, ${JSON.stringify(dir)});\nawait import(${JSON.stringify(fixture)});\n`,
  );
  const play = (played: ClaudeScript) =>
    writeFileSync(join(dir, "script.json"), JSON.stringify(played));
  play(script);
  return {
    searchPath,
    command,
    pids,
    play,
    heard: () => linesIn<ClaudeLine>(join(dir, "heard.jsonl")),
    turns: () => (existsSync(join(dir, "turns")) ? readFileSync(join(dir, "turns")).length : 0),
    starts: () => linesIn<ClaudeStart>(join(dir, "starts.jsonl")),
  };
}

function linesIn<Line>(file: string): Line[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Line);
}
