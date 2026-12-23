import { existsSync } from "node:fs";
import { appendFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { imageBytes, imageParts, imageReferenceOf } from "../images.ts";
import { messageText, promptMessage, textMessage } from "../messages.ts";
import { pngOf } from "../testing/index.ts";
import { checkpointForPrompt, restorePointOf } from "./entries.ts";
import { pictureDirFor } from "./pictures.ts";
import { SessionStore } from "./store.ts";

const tempDir = scratchDirs("keywork-session-");

async function sessionFile(name = "session.jsonl"): Promise<string> {
  return join(await tempDir(), name);
}

describe("SessionStore", () => {
  it("materializes on disk only when the first entry lands", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");

    expect(existsSync(file)).toBe(false);
    await store.append(textMessage("user", "first"));
    expect(existsSync(file)).toBe(true);

    const reopened = await SessionStore.open(file);
    expect(reopened.header.id).toBe(store.header.id);
    expect(reopened.messages()).toEqual([textMessage("user", "first")]);
  });

  it("marks a creature report at its place among the messages and keeps it out of them", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    const origin = { kind: "creature", creature: "pip", thread: "t1" } as const;
    const text = 'Thread "triage" finished: nothing needs you today.';
    await store.append(textMessage("user", "hi"));
    const report = await store.appendCreatureReport(text, origin);
    await store.append(textMessage("assistant", "hello"));

    const reopened = await SessionStore.open(file);

    expect(reopened.messages()).toEqual([
      textMessage("user", "hi"),
      textMessage("assistant", "hello"),
    ]);
    expect(reopened.messageMarks().reports).toEqual([
      { index: 1, entryId: report.id, at: report.timestamp, text, origin },
    ]);
  });

  it("marks a frame as a report of kind frame with its prompt at the marked index", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    const origin = { kind: "creature", creature: "vey", thread: "s1" } as const;
    const frame = "You are Vey. Introduce yourself.";
    const mark = await store.appendCreatureReport(frame, origin, "frame");
    await store.append(textMessage("user", frame));
    await store.append(textMessage("assistant", "I am Vey."));

    const reopened = await SessionStore.open(file);

    expect(reopened.messages()[0]).toEqual(textMessage("user", frame));
    expect(reopened.messageMarks().reports).toEqual([
      { index: 0, entryId: mark.id, at: mark.timestamp, text: frame, origin, kind: "frame" },
    ]);
  });

  it("serializes overlapping appends into one linear chain in file order", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    await store.append(textMessage("user", "seed"));

    const [message, custom] = await Promise.all([
      store.append(textMessage("assistant", "answer")),
      store.appendCustom("shell_reset", {}),
    ]);

    expect(store.activePath().map((entry) => entry.id)).toEqual([
      store.entries()[0]?.id,
      message.id,
      custom.id,
    ]);
    expect(custom.parentId).toBe(message.id);
    expect(store.messages().map(messageText)).toEqual(["seed", "answer"]);

    const lines = (await readFile(file, "utf8")).trim().split("\n");
    const idsInFileOrder = lines.slice(1).map((line) => (JSON.parse(line) as { id: string }).id);
    expect(idsInFileOrder).toEqual(store.activePath().map((entry) => entry.id));
    expect((await SessionStore.open(file)).messages().map(messageText)).toEqual(["seed", "answer"]);
  });

  it("keeps a burst of appends linear while a branch is selected", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    const root = await store.append(textMessage("user", "root"));
    await store.append(textMessage("assistant", "abandoned"));
    store.branch(root.id);

    const written = await Promise.all(
      ["a", "b", "c"].map((text) => store.append(textMessage("assistant", text))),
    );

    expect(written[0]?.parentId).toBe(root.id);
    expect(written[1]?.parentId).toBe(written[0]?.id);
    expect(written[2]?.parentId).toBe(written[1]?.id);
    expect(store.messages().map(messageText)).toEqual(["root", "a", "b", "c"]);
  });

  it("survives a torn final line and reports it as dropped", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    await store.append(textMessage("user", "kept"));
    await appendFile(file, '{"type":"message","id":"torn', "utf8");

    const reopened = await SessionStore.open(file);

    expect(reopened.messages()).toEqual([textMessage("user", "kept")]);
    expect(reopened.droppedLines).toBe(1);
    expect(store.droppedLines).toBe(0);
  });

  it("closes a torn final line before the next append so neither entry is lost", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    await store.append(textMessage("user", "kept"));
    await appendFile(file, '{"type":"message","id":"torn', "utf8");

    const reopened = await SessionStore.open(file);
    await reopened.append(textMessage("assistant", "after the tear"));
    const again = await SessionStore.open(file);

    expect(again.messages().map(messageText)).toEqual(["kept", "after the tear"]);
    expect(again.droppedLines).toBe(1);
  });

  it("opens a file with a corrupt mid-file line and reports the drop", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    await store.append(textMessage("user", "first"));
    await store.append(textMessage("assistant", "second"));
    await store.append(textMessage("user", "third"));
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    lines[2] = '{"type":"message","id":"corrupt';
    await writeFile(file, `${lines.join("\n")}\n`, "utf8");

    const reopened = await SessionStore.open(file);

    expect(reopened.droppedLines).toBe(1);
    expect(reopened.entries()).toHaveLength(2);
    expect(reopened.messages().map(messageText)).toEqual(["third"]);
  });

  it("rejects files without a session header", async () => {
    const file = await sessionFile();
    await appendFile(file, '{"type":"message","id":"x","parentId":null}\n', "utf8");

    await expect(SessionStore.open(file)).rejects.toThrow(/not a keywork session/);
  });

  it("migrates legacy headers written before format version 3", async () => {
    const file = await sessionFile();
    await writeFile(
      file,
      '{"type":"session","id":"old","cwd":".","createdAt":"2026-01-01T00:00:00.000Z"}\n{"type":"message","id":"m1","parentId":null,"message":{"role":"user","parts":[{"type":"text","text":"hi"}]}}\n',
      "utf8",
    );

    const store = await SessionStore.open(file);

    expect(store.header.timestamp).toBe("2026-01-01T00:00:00.000Z");
    expect(store.header.version).toBe(1);
    expect(store.messages()).toEqual([textMessage("user", "hi")]);
  });

  it("forks from a mid-conversation entry and keeps both branches continuable", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    const root = await store.append(textMessage("user", "start"));
    await store.append(textMessage("assistant", "first branch"));

    store.branch(root.id);
    await store.append(textMessage("assistant", "second branch"));

    expect(store.messages().map(messageText)).toEqual(["start", "second branch"]);

    const reopened = await SessionStore.open(file);
    expect(reopened.messages().map(messageText)).toEqual(["start", "second branch"]);

    reopened.branch(root.id);
    await reopened.append(textMessage("assistant", "third branch"));
    expect(reopened.entries()).toHaveLength(4);
    expect(reopened.tree()[0]?.children).toHaveLength(3);
  });

  it("round-trips a checkpoint tag on a user turn through disk", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    const tagged = await store.append(textMessage("user", "change files"), undefined, "abc123");
    const untagged = await store.append(textMessage("assistant", "done"));

    expect(tagged.checkpoint).toBe("abc123");
    expect(untagged.checkpoint).toBeUndefined();
    expect("checkpoint" in untagged).toBe(false);

    const reopened = await SessionStore.open(file);
    expect(reopened.entry(tagged.id)).toMatchObject({ checkpoint: "abc123" });
    expect(reopened.entry(untagged.id)).not.toHaveProperty("checkpoint");
  });

  it("keeps checkpoint tags across branch and clone", async () => {
    const dir = await tempDir();
    const store = await SessionStore.create(join(dir, "origin.jsonl"), ".");
    const root = await store.append(textMessage("user", "start"), undefined, "tree-root");
    await store.append(textMessage("assistant", "first"));

    store.branch(root.id);
    await store.append(textMessage("assistant", "second"));
    expect(store.entry(root.id)).toMatchObject({ checkpoint: "tree-root" });

    const clone = await store.clone(join(dir, "clone.jsonl"));
    expect(clone.entry(root.id)).toMatchObject({ checkpoint: "tree-root" });
    const reopened = await SessionStore.open(join(dir, "clone.jsonl"));
    expect(reopened.entry(root.id)).toMatchObject({ checkpoint: "tree-root" });
  });

  it("loads sessions written before checkpoint tags existed", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    await store.append(textMessage("user", "old prompt"));
    await appendFile(
      file,
      '{"type":"message","id":"legacy","parentId":null,"timestamp":"","message":{"role":"user","parts":[{"type":"text","text":"older"}]}}\n',
      "utf8",
    );

    const reopened = await SessionStore.open(file);
    expect(reopened.entries()).toHaveLength(2);
    expect(checkpointForPrompt(reopened.tree(), 0)).toEqual({
      restorable: false,
      reason: "turn-not-checkpointed",
    });
  });

  it("refuses to branch from an unknown entry", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    expect(() => store.branch("missing")).toThrow(/no session entry/);
  });

  it("labels round-trip and can anchor a fork", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    const target = await store.append(textMessage("user", "important point"));
    await store.append(textMessage("assistant", "later"));
    await store.setLabel(target.id, "checkpoint");

    const reopened = await SessionStore.open(file);
    expect(reopened.labelFor(target.id)).toBe("checkpoint");

    const labeled = reopened.entryForLabel("checkpoint");
    expect(labeled?.id).toBe(target.id);
    reopened.branch((labeled as { id: string }).id);
    await reopened.append(textMessage("assistant", "fork at label"));
    expect(reopened.messages().map(messageText)).toEqual(["important point", "fork at label"]);
  });

  it("clears a label with undefined", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    const target = await store.append(textMessage("user", "x"));
    await store.setLabel(target.id, "temp");
    await store.setLabel(target.id, undefined);

    expect(store.labelFor(target.id)).toBeUndefined();
    expect(store.labels().size).toBe(0);
  });

  it("builds a tree with branch points, labels, and the active path", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    const root = await store.append(textMessage("user", "root"));
    const left = await store.append(textMessage("assistant", "left"));
    store.branch(root.id);
    const right = await store.append(textMessage("assistant", "right"));
    await store.setLabel(right.id, "winner");

    const [rootNode] = store.tree();
    expect(rootNode?.entry.id).toBe(root.id);
    expect(rootNode?.children.map((child) => child.entry.id)).toContain(left.id);
    const rightNode = rootNode?.children.find((child) => child.entry.id === right.id);
    expect(rightNode?.label).toBe("winner");
    expect(rightNode?.onActivePath).toBe(true);
    expect(rootNode?.children.find((child) => child.entry.id === left.id)?.onActivePath).toBe(
      false,
    );
  });

  it("clones the active path into a fresh session referencing its parent", async () => {
    const dir = await tempDir();
    const source = await SessionStore.create(join(dir, "source.jsonl"), ".");
    const root = await source.append(textMessage("user", "shared"));
    await source.append(textMessage("assistant", "kept in clone"));
    source.branch(root.id);
    await source.append(textMessage("assistant", "not in clone"));

    const clone = await source.clone(join(dir, "clone.jsonl"));

    expect(clone.header.parentSession).toBe(source.file);
    expect(clone.header.id).not.toBe(source.header.id);
    expect(clone.messages().map(messageText)).toEqual(["shared", "not in clone"]);

    await clone.append(textMessage("user", "clone continues"));
    await source.append(textMessage("user", "source continues"));
    expect((await SessionStore.open(clone.file)).messages().map(messageText)).toEqual([
      "shared",
      "not in clone",
      "clone continues",
    ]);
    expect((await SessionStore.open(source.file)).messages().map(messageText)).toEqual([
      "shared",
      "not in clone",
      "source continues",
    ]);
  });

  it("clones from an explicit entry point", async () => {
    const dir = await tempDir();
    const source = await SessionStore.create(join(dir, "source.jsonl"), ".");
    const first = await source.append(textMessage("user", "one"));
    await source.append(textMessage("assistant", "two"));

    const clone = await source.clone(join(dir, "clone.jsonl"), first.id);

    expect(clone.messages().map(messageText)).toEqual(["one"]);
  });

  it("serves compaction-aware messages: summary plus kept tail", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    await store.append(textMessage("user", "old question"));
    await store.append(textMessage("assistant", "old answer"));
    const kept = await store.append(textMessage("user", "recent question"));
    await store.append(textMessage("assistant", "recent answer"));
    await store.appendCompaction({
      summary: "## Goal\nsummarized",
      firstKeptEntryId: kept.id,
      tokensBefore: 1234,
    });

    expect(store.messages().map(messageText)).toEqual([
      "## Goal\nsummarized",
      "recent question",
      "recent answer",
    ]);
  });

  it("keeps a message's pictures as files beside the log and writes only their reference into it", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    const [window, dialog] = imageParts([pngOf(4096, 1), pngOf(512, 2)]);
    if (window === undefined || dialog === undefined) throw new Error("no pictures");
    const asked = promptMessage("what is wrong here?", [window, { ...window }, dialog]);

    const entry = await store.append(asked);

    const told = (bytes: number) => ({
      type: "image",
      mediaType: "image/png",
      bytes,
      id: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    const kept = [{ type: "text", text: "what is wrong here?" }, told(4096), told(4096), told(512)];
    expect(asked.parts).toEqual(kept);
    expect(asked.parts[1]).toEqual(asked.parts[2]);
    const [, written] = (await readFile(file, "utf8")).split("\n");
    expect(written).toBe(JSON.stringify(entry));
    expect(written).not.toContain(window.data.slice(0, 64));
    expect(await readdir(pictureDirFor(file))).toHaveLength(2);
    const reopened = await SessionStore.open(file);
    expect(reopened.messages()).toEqual([{ role: "user", parts: kept }]);
    expect(await reopened.picture(imageReferenceOf(dialog).id)).toEqual({
      mediaType: "image/png",
      bytes: imageBytes(dialog),
    });
  });

  it("reads a log written with its pictures inline as it always did, and leaves that log as it is", async () => {
    const file = await sessionFile();
    const [window] = imageParts([pngOf(4096)]);
    if (window === undefined) throw new Error("no picture");
    const written = [
      '{"type":"session","version":3,"id":"inline-session","timestamp":"2026-12-01T10:00:00.000Z","cwd":"."}',
      `{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-01T10:00:01.000Z","message":{"role":"user","parts":[{"type":"text","text":"what is this?"},{"type":"image","mediaType":"image/png","data":"${window.data}"}]}}`,
      "",
    ].join("\n");
    await writeFile(file, written, "utf8");

    const store = await SessionStore.open(file);
    await store.append(textMessage("assistant", "a window"));

    expect(store.messages()[0]?.parts).toEqual([{ type: "text", text: "what is this?" }, window]);
    expect(await store.picture(imageReferenceOf(window).id)).toEqual({
      mediaType: "image/png",
      bytes: imageBytes(window),
    });
    expect((await readFile(file, "utf8")).startsWith(written)).toBe(true);
    expect(existsSync(pictureDirFor(file))).toBe(false);
  });

  it("gives a branch its own copy of the pictures on its path, whichever way they were written", async () => {
    const file = await sessionFile("source.jsonl");
    const [window, inline] = imageParts([pngOf(4096, 1), pngOf(512, 2)]);
    if (window === undefined || inline === undefined) throw new Error("no pictures");
    const before = [
      '{"type":"session","version":3,"id":"source-session","timestamp":"2026-12-01T10:00:00.000Z","cwd":"."}',
      `{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-01T10:00:01.000Z","message":{"role":"user","parts":[{"type":"image","mediaType":"image/png","data":"${inline.data}"}]}}`,
      "",
    ].join("\n");
    await writeFile(file, before, "utf8");
    const store = await SessionStore.open(file);
    const shown = await store.append(promptMessage("and this?", [window]));

    const branch = await store.clone(join(await tempDir(), "branch.jsonl"));
    await store.dropImages(shown.id);

    const ids = [inline, window].map((each) => imageReferenceOf(each).id);
    expect((await readdir(pictureDirFor(branch.file))).sort()).toEqual(
      ids.map((id) => `${id}.png`).sort(),
    );
    expect(await readFile(branch.file, "utf8")).not.toContain(inline.data.slice(0, 64));
    for (const each of [inline, window]) {
      expect(await branch.picture(imageReferenceOf(each).id)).toMatchObject({
        bytes: imageBytes(each),
      });
    }
    expect((await readFile(file, "utf8")).startsWith(before)).toBe(true);
    expect(await store.picture(imageReferenceOf(window).id)).toBeUndefined();
  });

  it("takes a forgotten message's pictures out of the log and the folder, but none another message holds", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    const [window, dialog] = imageParts([pngOf(4096, 1), pngOf(512, 2)]);
    if (window === undefined || dialog === undefined) throw new Error("no pictures");
    const [shared, alone] = [imageReferenceOf(window).id, imageReferenceOf(dialog).id];
    const first = await store.append(promptMessage("what is wrong here?", [window, dialog]));
    await store.append(textMessage("assistant", "the title bar"));
    const second = await store.append(promptMessage("", [{ ...window }]));
    await writeFile(join(pictureDirFor(file), "notes.txt"), "not a picture of this log");
    const before = (await readFile(file, "utf8")).split("\n");

    expect(await store.dropImages(first.id)).toBe(2);

    expect((await readdir(pictureDirFor(file))).sort()).toEqual([`${shared}.png`, "notes.txt"]);
    expect(await store.picture(alone)).toBeUndefined();
    expect(await store.picture(shared)).toMatchObject({ bytes: imageBytes(window) });
    const after = (await readFile(file, "utf8")).split("\n");
    expect(after[1]).not.toContain(shared);
    expect([after[0], after[2], after[3]]).toEqual([before[0], before[2], before[3]]);

    expect(await store.dropImages(second.id)).toBe(1);
    expect(await store.dropImages(second.id)).toBe(0);
    expect(await readdir(pictureDirFor(file))).toEqual(["notes.txt"]);
    const kept = [
      textMessage("user", "what is wrong here?"),
      textMessage("assistant", "the title bar"),
      textMessage("user", "(a picture, since forgotten)"),
    ];
    expect(store.messages()).toEqual(kept);
    expect((await SessionStore.open(file)).messages()).toEqual(kept);
  });

  it("still holds the pictures of messages a compaction folded away, and says when a file is gone", async () => {
    const file = await sessionFile();
    const store = await SessionStore.create(file, ".");
    const [window] = imageParts([pngOf(4096)]);
    if (window === undefined) throw new Error("no picture");
    const { id } = imageReferenceOf(window);
    await store.append(promptMessage("what is this?", [window]));
    const reply = await store.append(textMessage("assistant", "a window"));
    await store.appendCompaction({
      summary: "a window",
      firstKeptEntryId: reply.id,
      tokensBefore: 9,
    });

    expect(store.messages().flatMap(({ parts }) => parts.map(({ type }) => type))).toEqual([
      "text",
      "text",
    ]);
    expect(await store.picture(id)).toMatchObject({ bytes: imageBytes(window) });

    await rm(join(pictureDirFor(file), `${id}.png`));
    expect(await store.picture(id)).toBe("missing");
    expect(await store.picture("0".repeat(32))).toBeUndefined();
  });

  it("reports stats that match a known fixture exactly", async () => {
    const store = await SessionStore.create(
      await sessionFile(),
      ".",
      new Date("2026-08-10T10:00:00.000Z"),
    );
    const root = await store.append(textMessage("user", "q"));
    await store.append(textMessage("assistant", "a"), { inputTokens: 100, outputTokens: 20 });
    store.branch(root.id);
    await store.append(textMessage("assistant", "b"), { inputTokens: 110, outputTokens: 30 });
    await store.setLabel(root.id, "start");
    await store.appendCompaction({
      summary: "s",
      firstKeptEntryId: root.id,
      tokensBefore: 500,
      usage: { inputTokens: 40, outputTokens: 10 },
    });

    const stats = store.stats();

    expect(stats).toEqual({
      entries: 5,
      messages: 3,
      userMessages: 1,
      branchPoints: 1,
      labels: 1,
      compactions: 1,
      usage: { inputTokens: 250, outputTokens: 60 },
      cost: { nanos: 0, pricedTurns: 0, meteredTurns: 0, unpricedTurns: 3 },
      createdAt: "2026-08-10T10:00:00.000Z",
      lastActivityAt: stats.lastActivityAt,
    });
    expect(stats.lastActivityAt).not.toBe("");
  });
});

describe("checkpointForPrompt", () => {
  it("resolves the tagged tree for a prompt ordinal on the active path", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    await store.append(textMessage("user", "first"), undefined, "tree-first");
    await store.append(textMessage("assistant", "re: first"));
    await store.append(textMessage("user", "second"), undefined, "tree-second");
    await store.append(textMessage("assistant", "re: second"));

    expect(checkpointForPrompt(store.tree(), 0)).toEqual({ restorable: true, tree: "tree-first" });
    expect(checkpointForPrompt(store.tree(), 1)).toEqual({ restorable: true, tree: "tree-second" });
  });

  it("reports prompt-not-found for an ordinal past the active path", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    await store.append(textMessage("user", "only"), undefined, "tree-only");

    expect(checkpointForPrompt(store.tree(), 1)).toEqual({
      restorable: false,
      reason: "prompt-not-found",
    });
    expect(checkpointForPrompt([], 0)).toEqual({ restorable: false, reason: "prompt-not-found" });
  });

  it("reports turn-not-checkpointed instead of guessing a tree", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    await store.append(textMessage("user", "tagged"), undefined, "tree-tagged");
    await store.append(textMessage("user", "untagged"));

    expect(checkpointForPrompt(store.tree(), 1)).toEqual({
      restorable: false,
      reason: "turn-not-checkpointed",
    });
  });

  it("follows the active branch, not abandoned siblings", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    const root = await store.append(textMessage("user", "root"), undefined, "tree-root");
    await store.append(textMessage("user", "abandoned"), undefined, "tree-abandoned");
    store.branch(root.id);
    await store.append(textMessage("user", "active"), undefined, "tree-active");

    expect(checkpointForPrompt(store.tree(), 1)).toEqual({ restorable: true, tree: "tree-active" });
  });
});

describe("restorePointOf", () => {
  it("names a turn's prompt, the first tree a mutation tagged from it on, and how many turns go", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    await store.append(textMessage("user", "first"), undefined, "tree-first");
    await store.append(textMessage("assistant", "re: first"));
    const second = await store.append(textMessage("user", "read only"));
    await store.append(textMessage("assistant", "re: second"));
    await store.append(textMessage("user", "third"), undefined, "tree-third");
    const path = store.activePath();

    expect(restorePointOf(path, 2)).toEqual({
      prompt: second,
      files: "tree-third",
      undoneTurns: 2,
    });
    expect(restorePointOf(path, 1)?.files).toBe("tree-first");
    expect(restorePointOf(path, 3)?.undoneTurns).toBe(1);
  });

  it("leaves the files alone when no turn from there on changed them, and knows no turn past the path", async () => {
    const store = await SessionStore.create(await sessionFile(), ".");
    await store.append(textMessage("user", "tagged"), undefined, "tree-tagged");
    await store.append(textMessage("user", "untagged"));
    const path = store.activePath();

    expect(restorePointOf(path, 2)?.files).toBeUndefined();
    for (const turn of [0, 3, 1.5, -1]) expect(restorePointOf(path, turn)).toBeUndefined();
  });
});
