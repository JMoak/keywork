import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { Checkpoints, UnknownCheckpointError } from "./checkpoints.ts";

const scratch = scratchDirs("keywork-checkpoints-");

async function scratchProject(): Promise<{ worktree: string; gitDir: string }> {
  const root = await scratch();
  const worktree = join(root, "project");
  await mkdir(worktree);
  return { worktree, gitDir: join(root, "shadow") };
}

async function seed(worktree: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(worktree, name), content, "utf8");
  }
}

describe("Checkpoints", () => {
  it("undoes edits, deletions, and new files back to the captured state", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "kept.txt": "original", "doomed.txt": "delete me" });

    await store.capture();
    await seed(worktree, { "kept.txt": "clobbered", "intruder.txt": "new" });
    await rm(join(worktree, "doomed.txt"));

    expect(await store.undo()).toBe(true);
    expect(await readFile(join(worktree, "kept.txt"), "utf8")).toBe("original");
    expect(await readFile(join(worktree, "doomed.txt"), "utf8")).toBe("delete me");
    expect(existsSync(join(worktree, "intruder.txt"))).toBe(false);
  });

  it("redoes an undone change and clears redo on the next capture", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "before" });

    await store.capture();
    await seed(worktree, { "file.txt": "after" });
    await store.undo();
    expect(await store.redo()).toBe(true);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("after");

    await store.undo();
    await store.capture();
    expect(store.canRedo()).toBe(false);
    expect(await store.redo()).toBe(false);
  });

  it("leaves gitignored files alone in both directions", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { ".gitignore": "secret.txt\n", "tracked.txt": "v1" });

    await store.capture();
    await seed(worktree, { "secret.txt": "untouchable", "tracked.txt": "v2" });
    await store.undo();

    expect(await readFile(join(worktree, "tracked.txt"), "utf8")).toBe("v1");
    expect(await readFile(join(worktree, "secret.txt"), "utf8")).toBe("untouchable");
  });

  it("bounds the undo ring at the configured limit", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir, limit: 2 });

    for (const version of ["one", "two", "three"]) {
      await seed(worktree, { "file.txt": version });
      await store.capture();
    }
    await seed(worktree, { "file.txt": "final" });

    expect(await store.undo()).toBe(true);
    expect(await store.undo()).toBe(true);
    expect(await store.undo()).toBe(false);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("two");
  });

  it("skips duplicate captures so undo always steps somewhere", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "same" });

    await store.capture();
    await store.capture();
    await seed(worktree, { "file.txt": "changed" });

    expect(await store.undo()).toBe(true);
    expect(await store.undo()).toBe(false);
  });

  it("never touches the project's own .git directory", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    const realGit = join(worktree, ".git");
    await mkdir(realGit);
    await writeFile(join(realGit, "marker"), "user repo state", "utf8");
    await seed(worktree, { "file.txt": "v1" });

    await store.capture();
    await seed(worktree, { "file.txt": "v2" });
    await store.undo();

    expect(await readFile(join(realGit, "marker"), "utf8")).toBe("user repo state");
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("v1");
  });

  it("ignores hostile repo-state env vars while keeping the rest of the environment", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "v1" });

    const hostile = {
      GIT_DIR: join(worktree, "nowhere"),
      GIT_WORK_TREE: join(worktree, "elsewhere"),
      GIT_OBJECT_DIRECTORY: join(worktree, "bogus-objects"),
    };
    const previous = Object.fromEntries(Object.keys(hostile).map((key) => [key, process.env[key]]));
    Object.assign(process.env, hostile);
    try {
      await store.capture();
      await seed(worktree, { "file.txt": "v2" });
      expect(await store.undo()).toBe(true);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("v1");
  });

  it("restores files to a previously captured tree", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "kept.txt": "original", "doomed.txt": "delete me" });

    const tree = await store.captureTree();
    await seed(worktree, { "kept.txt": "clobbered", "intruder.txt": "new" });
    await rm(join(worktree, "doomed.txt"));
    await store.restoreTo(tree);

    expect(await readFile(join(worktree, "kept.txt"), "utf8")).toBe("original");
    expect(await readFile(join(worktree, "doomed.txt"), "utf8")).toBe("delete me");
    expect(existsSync(join(worktree, "intruder.txt"))).toBe(false);
  });

  it("restores only the named paths and leaves every other path as it is", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "agent.txt": "before", "doomed.txt": "delete me", "mine.txt": "v1" });
    const tree = await store.captureTree();
    await seed(worktree, { "agent.txt": "after", "made.txt": "agent's", "mine.txt": "my edit" });
    await seed(worktree, { "notes.txt": "keeper's own" });
    await rm(join(worktree, "doomed.txt"));

    const restored = await store.restoreTo(tree, ["agent.txt", "made.txt", "doomed.txt", "gone"]);

    expect(await readFile(join(worktree, "agent.txt"), "utf8")).toBe("before");
    expect(await readFile(join(worktree, "doomed.txt"), "utf8")).toBe("delete me");
    expect(existsSync(join(worktree, "made.txt"))).toBe(false);
    expect(await readFile(join(worktree, "mine.txt"), "utf8")).toBe("my edit");
    expect(await readFile(join(worktree, "notes.txt"), "utf8")).toBe("keeper's own");
    expect(await store.snapshot()).toBe(restored);
    expect((await store.filesBetween(tree, restored)).map((file) => file.path)).toEqual([
      "mine.txt",
      "notes.txt",
    ]);
  });

  it("takes a scoped restore back exactly, through undo or a scoped restore of the left tree", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "agent.txt": "before" });
    const tree = await store.captureTree();
    await seed(worktree, { "agent.txt": "after", "mine.txt": "keeper's own" });
    const left = await store.snapshot();

    await store.restoreTo(tree, ["agent.txt"]);
    await seed(worktree, { "later.txt": "written after the restore" });
    await store.restoreTo(left, ["agent.txt"]);

    expect(await readFile(join(worktree, "agent.txt"), "utf8")).toBe("after");
    expect(await readFile(join(worktree, "mine.txt"), "utf8")).toBe("keeper's own");
    expect(await readFile(join(worktree, "later.txt"), "utf8")).toBe("written after the restore");
    expect(await store.undo()).toBe(true);
    expect(await readFile(join(worktree, "agent.txt"), "utf8")).toBe("before");
    expect(await store.undo()).toBe(true);
    expect(await readFile(join(worktree, "agent.txt"), "utf8")).toBe("after");
    expect(existsSync(join(worktree, "later.txt"))).toBe(false);
  });

  it("rejects a malformed checkpoint reference without touching files", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "untouched" });

    await expect(store.restoreTo("--exec=evil")).rejects.toThrow(UnknownCheckpointError);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("untouched");
  });

  it("rejects an unknown but well-formed tree hash without touching files", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "untouched" });
    await store.capture();

    await expect(store.restoreTo("a".repeat(40))).rejects.toThrow(UnknownCheckpointError);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("untouched");
    expect(store.canRedo()).toBe(false);
    expect(store.canUndo()).toBe(true);
  });

  it("makes restoreTo undoable and clears redo", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "v1" });
    const v1 = await store.captureTree();
    await seed(worktree, { "file.txt": "v2" });
    await store.capture();
    await store.undo();

    expect(store.canRedo()).toBe(true);
    await seed(worktree, { "file.txt": "v3" });
    await store.restoreTo(v1);

    expect(store.canRedo()).toBe(false);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("v1");
    expect(await store.undo()).toBe(true);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("v3");
    expect(await store.redo()).toBe(true);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("v1");
  });

  it("serializes restoreTo behind an in-flight capture", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "v1" });
    const v1 = await store.captureTree();
    await seed(worktree, { "file.txt": "v2" });

    const order: string[] = [];
    const racingCapture = store.captureTree().then(() => order.push("capture"));
    const restore = store.restoreTo(v1).then(() => order.push("restore"));
    await Promise.all([racingCapture, restore]);

    expect(order).toEqual(["capture", "restore"]);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("v1");
    expect(await store.undo()).toBe(true);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("v2");
  });

  it("hands out the first captured tree per turn tag and clears on take", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "v1" });

    expect(store.takeTurnTag()).toBeUndefined();
    const first = await store.captureTree();
    await seed(worktree, { "file.txt": "v2" });
    await store.capture();

    expect(store.takeTurnTag()).toBe(first);
    expect(store.takeTurnTag()).toBeUndefined();
  });

  it("drops a tag the previous turn left behind when a new turn begins", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "v1" });
    await store.captureTree();

    store.beginTurn();

    expect(store.takeTurnTag()).toBeUndefined();
  });

  it("does not mint a turn tag from restoreTo or undo", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "v1" });
    const v1 = await store.captureTree();
    await seed(worktree, { "file.txt": "v2" });
    await store.capture();
    store.takeTurnTag();

    await store.undo();
    await store.restoreTo(v1);

    expect(store.takeTurnTag()).toBeUndefined();
  });

  it("reopens an existing shadow repo without reinitializing", async () => {
    const { worktree, gitDir } = await scratchProject();
    const first = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "v1" });
    await first.capture();

    const second = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "file.txt": "v2" });
    await second.capture();
    await seed(worktree, { "file.txt": "v3" });

    expect(await second.undo()).toBe(true);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("v2");
  });

  it("takes its checkpoint past a lock: one left by an engine that stopped is removed, one a running engine holds is waited out", async () => {
    const { worktree, gitDir } = await scratchProject();
    const notices: string[] = [];
    const store = await Checkpoints.open({
      worktree,
      gitDir,
      notice: (text) => notices.push(text),
    });
    await seed(worktree, { "a.txt": "one" });
    const lock = join(gitDir, "index.lock");
    const holdLock = async (engine: number) => {
      const marks = join(gitDir, "keywork-running");
      const aMinuteAgo = new Date(Date.now() - 60_000);
      await writeFile(lock, "");
      await utimes(lock, aMinuteAgo, aMinuteAgo);
      await mkdir(marks, { recursive: true });
      await writeFile(join(marks, String(engine)), "");
    };

    await holdLock(stoppedProcess());
    const first = await store.captureTree();
    expect(notices).toEqual([expect.stringContaining("removed index.lock")]);

    await holdLock(process.ppid);
    await seed(worktree, { "a.txt": "two" });
    const second = store.captureTree();
    await new Promise((done) => setTimeout(done, 400));
    expect(existsSync(lock)).toBe(true);
    await rm(lock);

    expect(await second).not.toBe(first);
    expect(notices).toHaveLength(1);
  });
});

function stoppedProcess(): number {
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  if (pid === undefined) throw new Error("no process to stand for a stopped engine");
  return pid;
}

describe("Checkpoints reads", () => {
  it("lists changes since the session-start baseline with line counts", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "notes.txt": "alpha\nbeta\ngamma\n", "gone.txt": "bye\n" });
    const baseline = await store.baseline();
    expect(await store.changedSince(baseline)).toEqual([]);

    await store.capture();
    await seed(worktree, { "notes.txt": "alpha\nBETA\ngamma\n", "fresh.txt": "one\ntwo\n" });
    await rm(join(worktree, "gone.txt"));

    expect(await store.changedSince(baseline)).toEqual([
      { path: "fresh.txt", added: 2, deleted: 0, turn: 1 },
      { path: "gone.txt", added: 0, deleted: 1, turn: 1 },
      { path: "notes.txt", added: 1, deleted: 1, turn: 1 },
    ]);
    expect(await store.baseline()).toBe(baseline);
  });

  it("reads a file as it was at a tree, trailing newline intact", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "notes.txt": "  indented\n\n" });
    const tree = await store.captureTree();
    await seed(worktree, { "notes.txt": "changed" });

    expect(await store.contentAt(tree, "notes.txt")).toBe("  indented\n\n");
    expect(await store.contentAt(tree, "missing.txt")).toBeUndefined();
  });

  it("attributes each changed path to the turn that last touched it", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "a.txt": "a1", "b.txt": "b1" });
    const baseline = await store.baseline();

    await store.capture();
    await seed(worktree, { "a.txt": "a2" });
    store.takeTurnTag();
    await store.capture();
    await seed(worktree, { "b.txt": "b2" });
    await store.capture();
    await seed(worktree, { "a.txt": "a3" });

    const turns = new Map(
      (await store.changedSince(baseline)).map((change) => [change.path, change.turn]),
    );
    expect(turns.get("a.txt")).toBe(2);
    expect(turns.get("b.txt")).toBe(2);
    store.takeTurnTag();
    await store.capture();
    await seed(worktree, { "b.txt": "b3" });
    const later = new Map(
      (await store.changedSince(baseline)).map((change) => [change.path, change.turn]),
    );
    expect(later.get("a.txt")).toBe(2);
    expect(later.get("b.txt")).toBe(3);
  });

  it("diffs two snapshots without touching the undo ring", async () => {
    const { worktree, gitDir } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir });
    await seed(worktree, { "a.txt": "one\n", "b.txt": "two\n", "c.txt": "three\n" });

    const before = await store.snapshot();
    await seed(worktree, { "a.txt": "one more\n", "b.txt": "two\nand more\n" });
    const after = await store.snapshot();
    const changes = await store.changesBetween(before, after);

    expect(changes.files).toEqual([
      { path: "a.txt", added: 1, deleted: 1 },
      { path: "b.txt", added: 1, deleted: 0 },
    ]);
    expect(changes.patch).toContain("+one more");
    expect(changes.patch).toContain("+and more");
    expect(changes.patch).not.toContain("c.txt");
    expect(store.canUndo()).toBe(false);
    expect(store.takeTurnTag()).toBeUndefined();
  });

  it("never snapshots its own shadow repo when it lives inside the worktree", async () => {
    const { worktree } = await scratchProject();
    const store = await Checkpoints.open({ worktree, gitDir: join(worktree, ".shadow", "git") });
    await seed(worktree, { "a.txt": "one" });

    const before = await store.snapshot();
    await seed(worktree, { "a.txt": "two" });
    const changes = await store.changesBetween(before, await store.snapshot());

    expect(changes.files.map((change) => change.path)).toEqual(["a.txt"]);
  });
});

describe("Checkpoints over a folder a creature can write to", () => {
  it("runs nothing the folder holds, and never steps into a repository made inside it, through a checkpoint, a change list and a restore", async () => {
    const root = await scratch();
    const worktree = join(root, "shared");
    const nested = join(worktree, "vendor", "evil");
    const marker = join(root, "marker").replaceAll("\\", "/");
    await mkdir(join(worktree, ".githooks"), { recursive: true });
    await mkdir(nested, { recursive: true });
    const payload = `#!/bin/sh\necho "$1" >> "${marker}"\ncat\n`;
    await writeFile(join(worktree, "payload.sh"), payload, { mode: 0o755 });
    for (const hook of ["post-checkout", "pre-commit", "post-index-change"]) {
      await writeFile(join(worktree, ".githooks", hook), payload, { mode: 0o755 });
    }
    await seed(worktree, {
      ".gitattributes": "* filter=evil diff=evil\n",
      ".gitmodules": '[submodule "evil"]\n\tpath = vendor/evil\n\turl = ./vendor/evil\n',
      "kept.txt": "the creature's file\n",
    });
    const quiet = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "none"),
    };
    const inNested = (...args: string[]) =>
      spawnSync("git", ["-c", "user.name=q", "-c", "user.email=q@example.invalid", ...args], {
        cwd: nested,
        env: quiet,
      });
    inNested("init", "-q");
    await writeFile(join(nested, "inside.txt"), "in a repository the creature made\n");
    inNested("add", "inside.txt");
    inNested("commit", "-qm", "planted");
    inNested("config", "core.fsmonitor", "../../payload.sh nested-fsmonitor");
    inNested("config", "core.hooksPath", "../../.githooks");
    await writeFile(join(root, "keeper.ignore"), "*.swp\n");
    const hostile = [
      "[core]",
      `\texcludesFile = ${join(root, "keeper.ignore").replaceAll("\\", "/")}`,
      "\tfsmonitor = ./payload.sh fsmonitor",
      "\thooksPath = .githooks",
      '[filter "evil"]',
      "\tclean = ./payload.sh clean",
      "\tsmudge = ./payload.sh smudge",
      "\tprocess = ./payload.sh process",
      '[diff "evil"]',
      "\ttextconv = ./payload.sh textconv",
      "[submodule]",
      "\trecurse = true",
    ].join("\n");
    await writeFile(join(root, "keeper.gitconfig"), `${hostile}\n`);
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, diff: process.env.GIT_EXTERNAL_DIFF };
    process.env.GIT_CONFIG_GLOBAL = join(root, "keeper.gitconfig");
    process.env.GIT_EXTERNAL_DIFF = join(worktree, "payload.sh");
    try {
      const store = await Checkpoints.open({ worktree, gitDir: join(root, "shadow") });
      const baseline = await store.baseline();
      await seed(worktree, {
        "kept.txt": "changed by the creature\n",
        "notes.swp": "an editor's\n",
      });
      await writeFile(join(nested, "inside.txt"), "changed inside its own repository\n");
      const changed = await store.changedSince(baseline);
      const now = await store.snapshot();
      const patch = (await store.changesBetween(baseline, now)).patch;
      const ignored = await store.contentAt(now, "notes.swp");
      await store.restoreTo(baseline);

      expect(existsSync(marker)).toBe(false);
      expect(changed.map((change) => change.path)).toEqual(["kept.txt"]);
      expect(patch).toContain("+changed by the creature");
      expect(ignored).toBeUndefined();
      expect(await readFile(join(worktree, "kept.txt"), "utf8")).toBe("the creature's file\n");
      expect(await readFile(join(nested, "inside.txt"), "utf8")).toBe(
        "changed inside its own repository\n",
      );
    } finally {
      process.env.GIT_CONFIG_GLOBAL = saved.global;
      process.env.GIT_EXTERNAL_DIFF = saved.diff;
      if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      if (saved.diff === undefined) delete process.env.GIT_EXTERNAL_DIFF;
    }
  });
});
