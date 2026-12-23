import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { childDirFor, SessionStore } from "@keywork/engine";
import { scratchDirs } from "@keywork/shared/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionIndex } from "./serve-session-index.ts";

const tempDir = scratchDirs("keywork-session-index-");

afterEach(() => vi.restoreAllMocks());

describe("SessionIndex", () => {
  it("reads a file again only once it has changed, with helpers beside their parent", async () => {
    const dir = await tempDir();
    const parent = await stored(dir, "parent.jsonl", "Mend the clock");
    const childDir = childDirFor(parent.file);
    await mkdir(childDir);
    const child = SessionStore.createChild(join(childDir, "child.jsonl"), "/work", {
      sessionId: parent.header.id,
      callId: "c1",
    });
    await child.append({ role: "user", parts: [{ type: "text", text: "Look at the gears" }] });
    const index = new SessionIndex(dir);
    const opened = vi.spyOn(SessionStore, "open");

    const first = await index.list();
    expect(first.map(({ id, parent: of, title }) => ({ id, of, title }))).toEqual([
      { id: parent.header.id, of: undefined, title: "Mend the clock" },
      { id: child.header.id, of: parent.header.id, title: "Look at the gears" },
    ]);
    expect(await index.list()).toEqual(first);
    expect(opened).toHaveBeenCalledTimes(2);

    await parent.appendModelChange("house", "big");
    expect((await index.list())[0]).toMatchObject({ model: { provider: "house", model: "big" } });
    expect(opened).toHaveBeenCalledTimes(3);
  });

  it("leaves out a file it cannot read until it can, and one that has gone", async () => {
    const dir = await tempDir();
    const kept = await stored(dir, "kept.jsonl", "Kept");
    const gone = await stored(dir, "gone.jsonl", "Gone");
    await writeFile(join(dir, "torn.jsonl"), "not a session\n");
    const index = new SessionIndex(dir);
    expect(await idsIn(index)).toEqual([gone.header.id, kept.header.id]);

    await rm(gone.file);
    await appendFile(
      join(dir, "torn.jsonl"),
      `${JSON.stringify({ ...kept.header, id: "mended" })}\n`,
    );
    expect(await idsIn(index)).toEqual([kept.header.id, "mended"]);
  });

  it("tries a file again that could not be opened a moment ago, though it has not changed", async () => {
    const dir = await tempDir();
    const held = await stored(dir, "held.jsonl", "Held");
    const index = new SessionIndex(dir);
    vi.spyOn(SessionStore, "open").mockRejectedValueOnce(new Error("EBUSY"));
    expect(await idsIn(index)).toEqual([]);
    expect(await idsIn(index)).toEqual([held.header.id]);
  });

  it("answers an open session from memory, written yet or not", async () => {
    const dir = await tempDir();
    const unwritten = await SessionStore.create(join(dir, "new.jsonl"), "/work");
    const open = vi.spyOn(SessionStore, "open");
    expect(await idsIn(new SessionIndex(dir, () => [unwritten]))).toEqual([unwritten.header.id]);
    expect(open).not.toHaveBeenCalled();
  });
});

async function stored(dir: string, name: string, words: string): Promise<SessionStore> {
  const store = await SessionStore.create(join(dir, name), "/work");
  await store.append({ role: "user", parts: [{ type: "text", text: words }] });
  return store;
}

async function idsIn(index: SessionIndex): Promise<string[]> {
  return (await index.list()).map(({ id }) => id);
}
