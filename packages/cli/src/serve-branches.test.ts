import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it, vi } from "vitest";
import { branchBook, checkedOutBranch } from "./serve-branches.ts";

const tempDir = scratchDirs("keywork-branches-");

describe("checkedOutBranch", () => {
  it("reads the repository a folder is in, a linked worktree's own branch, and none when none is out", async () => {
    const root = await tempDir();
    const linked = join(root, "linked");
    const repository = join(root, "repository");
    const linkedGitDir = join(repository, ".git", "worktrees", "linked");
    await mkdir(join(repository, "src", "deep"), { recursive: true });
    await mkdir(linkedGitDir, { recursive: true });
    await mkdir(linked);
    await writeFile(join(repository, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(linkedGitDir, "HEAD"), "ref: refs/heads/feat/sundays\r\n");
    await writeFile(join(linked, ".git"), `gitdir: ${linkedGitDir}\n`);

    expect(await checkedOutBranch(join(repository, "src", "deep"))).toBe("main");
    expect(await checkedOutBranch(linked)).toBe("feat/sundays");
    await writeFile(join(repository, ".git", "HEAD"), `${"a".repeat(40)}\n`);
    expect(await checkedOutBranch(repository)).toBeUndefined();
  });
});

describe("branchBook", () => {
  it("answers what it last read without waiting, and tells only when that changes", async () => {
    let now = 0;
    let branch = "main";
    const changed = vi.fn();
    const read = vi.fn(async () => branch);
    const book = branchBook({ changed, read, staleMs: 100, now: () => now });

    expect(book.branchOf("/work")).toBeUndefined();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(book.branchOf("/work")).toBe("main");
    expect(read).toHaveBeenCalledTimes(1);

    now = 100;
    branch = "sundays";
    expect(book.branchOf("/work")).toBe("main");
    await vi.waitFor(() => expect(book.branchOf("/work")).toBe("sundays"));
    now = 200;
    book.branchOf("/work");
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
