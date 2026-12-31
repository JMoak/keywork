import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toolScope } from "./confine.ts";
import { editTool } from "./edit.ts";
import { previewCapBytes } from "./preview.ts";
import { writeTool } from "./write.ts";

const tempDirs: string[] = [];

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "keywork-preview-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("edit preview", () => {
  it("previews and writes dollar expressions literally for every match", async () => {
    const cwd = await workspace();
    const path = "literal.txt";
    const before = "a-token-b-token-c";
    const newText = "$$ $& $' $`";
    const after = `a-${newText}-b-${newText}-c`;
    await writeFile(join(cwd, path), before);
    const edit = editTool(toolScope(cwd));
    const request = { path, oldText: "token", newText, replaceAll: true };

    expect(await edit.preview?.(request)).toEqual({ path, before, after });
    await edit.execute(request);
    expect(await readFile(join(cwd, path), "utf8")).toBe(after);
  });

  it("leaves invalid UTF-8 and incomplete code points untouched", async () => {
    const cwd = await workspace();
    const path = "source.txt";
    const target = join(cwd, path);
    const edit = editTool(toolScope(cwd));
    const invalid = Buffer.from([0xff, 97, 98, 99]);
    await writeFile(target, invalid);
    const request = { path, oldText: "abc", newText: "def" };
    expect(await edit.preview?.(request)).toBeUndefined();
    await expect(edit.execute(request)).rejects.toThrow(/UTF-8/);
    expect(await readFile(target)).toEqual(invalid);

    const before = "\ufeff🍒abc\ufffd";
    await writeFile(target, before);
    for (const change of [{ oldText: "\ud83c" }, { newText: "\ud800" }]) {
      await expect(edit.execute({ ...request, ...change })).rejects.toThrow(/Unicode/);
      expect(await readFile(target, "utf8")).toBe(before);
    }
    const after = "\ufeff🍒def\ufffd";
    expect(await edit.preview?.(request)).toEqual({ path, before, after });
    await edit.execute(request);
    expect(await readFile(target)).toEqual(Buffer.from(after));
  });

  it("applies the edit to the file's current content without writing it", async () => {
    const cwd = await workspace();
    await mkdir(join(cwd, "src"));
    await writeFile(join(cwd, "src", "verbs.ts"), "split: 1,\nrotate: 2,\n");
    const preview = await editTool(toolScope(cwd)).preview?.({
      path: "src/verbs.ts",
      oldText: "rotate: 2",
      newText: "rotate: 3",
    });
    expect(preview).toEqual({
      path: "src/verbs.ts",
      before: "split: 1,\nrotate: 2,\n",
      after: "split: 1,\nrotate: 3,\n",
    });
    expect(await readFile(join(cwd, "src", "verbs.ts"), "utf8")).toBe("split: 1,\nrotate: 2,\n");
  });

  it("offers nothing when the edit would fail, the file is missing, binary or over the cap", async () => {
    const cwd = await workspace();
    const edit = editTool(toolScope(cwd));
    await writeFile(join(cwd, "twice.txt"), "x x");
    await writeFile(join(cwd, "blob.bin"), Buffer.from([104, 0, 105]));
    await writeFile(join(cwd, "huge.txt"), "y".repeat(previewCapBytes + 1));
    const previewOf = (path: string, oldText: string) =>
      edit.preview?.({ path, oldText, newText: "z" }).catch(() => "threw");
    expect(await previewOf("twice.txt", "x")).toBe("threw");
    expect(await previewOf("twice.txt", "absent")).toBe("threw");
    expect(await previewOf("missing.txt", "x")).toBeUndefined();
    expect(await previewOf("blob.bin", "h")).toBeUndefined();
    expect(await previewOf("huge.txt", "y")).toBeUndefined();
    expect(await edit.preview?.({ path: 3 })).toBeUndefined();
  });
});

describe("write preview", () => {
  it("shows a new file with no before and an existing one with its current content", async () => {
    const cwd = await workspace();
    const write = writeTool(toolScope(cwd));
    expect(await write.preview?.({ path: "notes/new.md", content: "hello\n" })).toEqual({
      path: "notes/new.md",
      before: null,
      after: "hello\n",
    });
    expect(existsSync(join(cwd, "notes"))).toBe(false);
    await writeFile(join(cwd, "old.md"), "before\n");
    expect(await write.preview?.({ path: "old.md", content: "after\n" })).toEqual({
      path: "old.md",
      before: "before\n",
      after: "after\n",
    });
  });

  it("names a path outside the working directory absolutely and offers nothing over the cap", async () => {
    const cwd = await workspace();
    const linked = await workspace();
    const write = writeTool(toolScope(cwd, [linked]));
    const outside = join(linked, "out.txt");
    expect((await write.preview?.({ path: outside, content: "x" }))?.path).toBe(outside);
    const oversized = "€".repeat(previewCapBytes / 3 + 1);
    expect(await write.preview?.({ path: "big.txt", content: oversized })).toBeUndefined();
  });
});
