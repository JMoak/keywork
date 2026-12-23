import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installOutsideProgram } from "../packages/engine/src/testing/index.ts";
import { refusalOf } from "./outside-live/folders.ts";
import { runOutsideLive } from "./outside-live/run.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keywork-outside-live-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("the folders of a live run", () => {
  it("are never a home folder or under its .keywork, and the state is apart, new or empty", () => {
    mkdirSync(join(dir, "home", ".keywork", "node"), { recursive: true });
    mkdirSync(join(dir, "used"));
    writeFileSync(join(dir, "used", "a.txt"), "a");
    const home = join(dir, "home");
    const work = join(dir, "work");
    const fresh = join(dir, "fresh", "one");
    for (const own of [home, join(home, ".keywork"), join(home, ".keywork", "new", "one")]) {
      expect(refusalOf({ folder: work, state: own }, home)).toMatch(/the state folder is your/);
      expect(refusalOf({ folder: own, state: fresh }, home)).toMatch(/the folder to work in is/);
    }
    expect(refusalOf({ folder: work, state: join(work, "state") }, home)).toMatch(/apart/);
    expect(refusalOf({ folder: work, state: join(dir, "used") }, home)).toMatch(/not empty/);
    expect(refusalOf({ folder: work, state: fresh }, home)).toBeUndefined();
  });
});

describe("a live run", () => {
  it("answers as each job says and tells what was written, over an engine opened twice", async () => {
    mkdirSync(join(dir, "bin"));
    const shim = installOutsideProgram(join(dir, "bin"), "codex", {
      turns: [
        [
          { files: [{ path: "refused.txt", kind: "add", diff: "no\n" }] },
          { say: "It was refused." },
          { usage: [10, 0, 1] },
        ],
        [
          { files: [{ path: "tea.txt", kind: "add", diff: "oolong\nsencha\n" }] },
          { say: "Written." },
          { usage: [10, 0, 1] },
        ],
        [{ say: "Oolong and sencha." }, { usage: [10, 0, 1] }],
        [
          { command: "date", reads: true, asks: false, prints: "Tuesday" },
          { say: "Tuesday." },
          { usage: [10, 0, 1] },
        ],
        [
          { files: [{ path: "twice.txt", kind: "add", diff: "one\n" }] },
          { say: "Done." },
          { usage: [10, 0, 1] },
        ],
      ],
    });
    const lines: string[] = [];

    const code = await runOutsideLive({
      folder: join(dir, "work"),
      state: join(dir, "state"),
      mode: "read-only",
      jobs: ["refuse", "write", "resume", "unasked", "twice"],
      limitMs: 15_000,
      env: { PATH: shim.searchPath },
      print: (line) => lines.push(line),
    });

    const told = lines.join("\n");
    expect(code).toBe(0);
    expect(told).toMatch(/request +write .*refused\.txt.* → denied/);
    expect(told).toMatch(/mode own · Your own settings · .* · where it starts/);
    expect(told).toMatch(/offers +acceptForSession · granted · Allow for this session/);
    expect(told).toMatch(/request +write .*twice\.txt.* → granted, acceptForSession/);
    expect(told).toMatch(/gate\.permission .*"tool":"bash".*"gate":"outside".*"asked":false/);
    expect(told).toMatch(/turn +1 · completed · no file changed/);
    expect(told).toMatch(/turn +2 · completed · tea\.txt \+2 -0/);
    expect(shim.heard().map(({ method }) => method)).toContain("thread/resume");
  });
});
