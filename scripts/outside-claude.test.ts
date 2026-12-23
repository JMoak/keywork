import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { installClaude } from "../packages/engine/src/testing/outside-claude.ts";
import { runOutsideLive } from "./outside-live/run.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keywork-outside-claude-"));
  mkdirSync(join(dir, "bin"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it("works through Claude in a whole engine, asked, answered and opened again", async () => {
  const folder = join(dir, "work");
  const written = { file_path: join(folder, "tea.txt"), content: "oolong\nsencha\n" };
  const shim = installClaude(join(dir, "bin"), {
    turns: [
      [{ tool: "Write", input: { file_path: "refused.txt", content: "no" } }, { say: "Refused." }],
      [{ tool: "Write", input: written }, { say: "Written." }],
      [{ say: "Oolong and sencha." }],
    ],
  });
  const lines: string[] = [];

  const code = await runOutsideLive({
    folder,
    state: join(dir, "state"),
    jobs: ["refuse", "write", "resume"],
    limitMs: 15_000,
    env: { PATH: shim.searchPath },
    model: "claude/tall",
    print: (line) => lines.push(line),
  });

  const told = lines.join("\n");
  expect(told).toMatch(/request +write .*refused\.txt.* → denied/);
  expect(told).toMatch(/turn +1 · completed · no file changed/);
  expect(told).toMatch(/turn +2 · completed · tea\.txt \+2 -0/);
  expect(code).toBe(0);
  const worked = shim.starts().filter(({ args }) => !args.includes("--safe-mode"));
  expect(worked.map(({ args }) => args.includes("--resume"))).toEqual([false, true]);
  expect(worked.every(({ args }) => args.includes("tall"))).toBe(true);
});
