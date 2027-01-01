import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProgramCommand } from "../outside/program.ts";
import type { ClaudeScript } from "./outside-claude-script.ts";
import { fixtureLines, installFixture } from "./outside-program.ts";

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
  return {
    ...installFixture(dir, "claude", "outside-claude-fixture.ts", script),
    heard: () => fixtureLines<ClaudeLine>(join(dir, "heard.jsonl")),
    turns: () => (existsSync(join(dir, "turns")) ? readFileSync(join(dir, "turns")).length : 0),
    starts: () => fixtureLines<ClaudeStart>(join(dir, "starts.jsonl")),
  };
}
