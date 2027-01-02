import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryFlushPrompt } from "../memory/flush.ts";
import { type ToolCallPart, type ToolResultPart, textMessage } from "../messages.ts";
import { MockProvider, textTurn } from "../mock-provider.ts";
import { compactSession } from "../session/compaction.ts";
import { contextBudgetFor } from "../session/context-budget.ts";
import { SessionStore } from "../session/store.ts";
import { encodeLine } from "./lines.ts";
import { outsideModeOf, recordOutsideMode } from "./mode.ts";
import { retellingOf } from "./prompt.ts";
import { outsideHistoryOf, outsideSessionOf, recordOutsideSession } from "./session.ts";

let dir: string;
let store: SessionStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "keywork-outside-session-"));
  store = await SessionStore.create(join(dir, "one.jsonl"), dir);
  await store.append(textMessage("user", "hello"));
  await recordOutsideSession(store, { agent: "oracle", session: "thread-1" });
  await store.append(textMessage("assistant", "hi"));
});

afterEach(() => rm(dir, { recursive: true, force: true }));

describe("the outside session of a conversation", () => {
  it("is found again after the engine starts anew, and belongs to one agent only", async () => {
    const reopened = await SessionStore.open(store.file);
    expect(outsideSessionOf(reopened, "oracle")).toBe("thread-1");
    expect(outsideSessionOf(reopened, "another")).toBeUndefined();
  });

  it("is not shared with a copy of the conversation", async () => {
    const copy = await store.clone(join(dir, "two.jsonl"));
    expect(copy.activePath()).toHaveLength(3);
    expect(outsideSessionOf(copy, "oracle")).toBeUndefined();
    expect(outsideSessionOf(store, "oracle")).toBe("thread-1");
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      "something it heard was undone",
      async () => {
        const kept = store.leafId() ?? "";
        await store.append(textMessage("user", "and then?"));
        store.branch(kept);
        await store.append(textMessage("user", "never mind"));
      },
    ],
    [
      "another model answered in between",
      async () => {
        await store.appendModelChange("ollama", "small");
        await store.append(textMessage("assistant", "from elsewhere"));
        await store.appendModelChange("oracle", "big");
      },
    ],
    [
      "a message was rewritten",
      () => store.appendContextEdit(store.activePath()[0]?.id ?? "", "hello there"),
    ],
  ])("is left behind once %s", async (_name, happens) => {
    await happens();
    expect(outsideSessionOf(store, "oracle")).toBeUndefined();
  });

  it("stays through a change of its own model", async () => {
    await store.appendModelChange("oracle", "bigger");
    expect(outsideSessionOf(store, "oracle")).toBe("thread-1");
  });
});

describe("the mode of a conversation", () => {
  it("is the last one chosen, whatever was undone since, for the program it was chosen for", async () => {
    await recordOutsideMode(store, { agent: "oracle", mode: "bold" });
    const kept = store.leafId() ?? "";
    await store.append(textMessage("user", "careful now"));
    await recordOutsideMode(store, { agent: "oracle", mode: "careful" });
    store.branch(kept);
    await store.append(textMessage("user", "never mind"));

    const reopened = await SessionStore.open(store.file);
    expect(outsideModeOf(reopened, "oracle")).toBe("careful");
    expect(outsideModeOf(reopened)).toBe("careful");
    expect(outsideModeOf(reopened, "another")).toBeUndefined();
  });

  it("stays through a change of model and is dropped by a move to another program", async () => {
    await recordOutsideMode(store, { agent: "oracle", mode: "bold" });
    await store.appendModelChange("oracle", "bigger");
    expect(outsideModeOf(store, "oracle")).toBe("bold");
    await store.appendModelChange("ollama", "small");
    await store.appendModelChange("oracle", "big");
    expect(outsideModeOf(store, "oracle")).toBeUndefined();
  });
});

describe("retellingOf", () => {
  it("keeps the active summary without the pinned skill or a flush reply cut from its prompt", async () => {
    await store.append({
      role: "assistant",
      parts: [{ type: "tool-call", callId: "one", name: "skill", arguments: { name: "paint" } }],
    });
    const skill = await store.append({
      role: "tool",
      parts: [{ type: "tool-result", callId: "one", output: "private skill", isError: false }],
    });
    const flush = [
      textMessage("user", memoryFlushPrompt),
      textMessage("assistant", "private fact"),
    ];
    await store.appendMemoryFlush(flush);
    const reply = store.leafId();
    const compacted = await compactSession(store, new MockProvider([textTurn("Painted.")]), {
      budget: { ...contextBudgetFor(200), keepRecent: 1 },
    });
    expect(compacted?.firstKeptEntryId).toBe(reply);
    expect(compacted?.summary).toContain("private skill");
    await store.appendContextEdit(skill.id, null);
    await store.appendMemoryFlush(flush);
    const branch = await store.appendBranchSummary({ fromId: skill.id, summary: "Moved." });
    await store.append(textMessage("user", "off this branch"));
    store.branch(branch.id);
    const edited = await store.append(textMessage("user", "original"));
    await store.appendContextEdit(edited.id, "changed");
    await store.append(textMessage("user", memoryFlushPrompt));
    await store.append(textMessage("assistant", "private fact from an older session"));
    await store.append(textMessage("user", "Review the draft."));
    await store.append(textMessage("assistant", "ordinary reply"));

    const reopened = await SessionStore.open(store.file);
    const told = retellingOf(outsideHistoryOf(reopened));
    expect(told?.split("\n").slice(1)).toEqual([
      "- Summary: Painted.",
      "- Summary: Moved.",
      "- Keeper: changed",
      "- Keeper: Review the draft.",
      "- You: ordinary reply",
    ]);
  });

  it("names the work without forwarding arbitrary tool arguments", () => {
    const call = (name: string, args: unknown): ToolCallPart => ({
      type: "tool-call",
      callId: name,
      name,
      arguments: args,
    });
    const told = retellingOf([
      {
        role: "assistant",
        parts: [
          call("write", { path: "notes.md", content: "private draft" }),
          call("read", { path: "/private/notes.md" }),
          call("edit", { path: "https://example.invalid/?private" }),
          call("relay__send", { body: "private message" }),
          call("search", { query: "private question" }),
          call("fetch", { url: "https://example.invalid/?private" }),
          call("bash", { command: "bun test && echo private" }),
        ],
      },
    ]);
    expect(told).toContain("(no result: write notes.md)");
    expect(told).toContain("(no result: relay__send)");
    expect(told).toContain("(no result: bash)");
    expect(told).not.toMatch(/private|https/);
  });

  it("keeps whole outcomes when a long batch ends in trouble", () => {
    const calls = Array.from(
      { length: 42 },
      (_, index): ToolCallPart => ({
        type: "tool-call",
        name: "write",
        callId: String(index),
        arguments: { path: `${index}.md` },
      }),
    );
    const done = calls.slice(0, -1).map(
      ({ callId }, index): ToolResultPart => ({
        type: "tool-result",
        callId,
        output: "private",
        isError: index === 39,
        exitCode: index === 40 ? 2 : 0,
      }),
    );
    const told = retellingOf([
      { role: "assistant", parts: calls },
      { role: "tool", parts: done },
    ]);
    expect(told).toContain("39 reported success, 1 error or refusal, 1 nonzero exit, 1 no result");
    expect(told).toContain("(error or refusal: write 39.md)");
    expect(told).toContain("(exit 2: write 40.md)");
    expect(told).toContain("(no result: write 41.md)");
    expect(told).not.toContain("private");
  });

  it.each([798, 799])(
    "keeps whole characters when an emoji follows %i letters at a cut",
    (count) => {
      const told = retellingOf([textMessage("user", `${"a".repeat(count)}🌲more`)]);
      expect(told).toMatch(/a…$/);
      expect(JSON.parse(encodeLine({ told })).told).toBe(told);
    },
  );

  it("keeps results with their own calls when an id returns, even if one answer is missing", () => {
    const write = (path: string): ToolCallPart => ({
      type: "tool-call",
      name: "write",
      callId: "one",
      arguments: { path },
    });
    const ok: ToolResultPart = { type: "tool-result", callId: "one", isError: false, output: "" };
    const told = retellingOf([
      { role: "assistant", parts: [write("first")] },
      { role: "tool", parts: [ok] },
      { role: "assistant", parts: [write("middle")] },
      textMessage("user", "and the last one"),
      { role: "assistant", parts: [write("last")] },
      { role: "tool", parts: [{ ...ok, isError: true }] },
      { role: "assistant", parts: [write("duplicate"), write("concurrent")] },
      { role: "tool", parts: [ok] },
      { role: "assistant", parts: [write("contradictory")] },
      { role: "tool", parts: [ok, { ...ok, isError: true }] },
    ]);
    expect(told).toContain("reported success: write first");
    expect(told).toContain("no result: write middle");
    expect(told).toContain("error or refusal: write last");
    expect(told).toContain("ambiguous result: write duplicate");
    expect(told).toContain("ambiguous result: write concurrent");
    expect(told).toContain("ambiguous result: write contradictory");
  });

  it("matches out-of-order answers by id and keeps the results ahead of a long reply", () => {
    const call = (callId: string): ToolCallPart => ({
      type: "tool-call",
      callId,
      name: "bash",
      arguments: { command: callId },
    });
    const result = (callId: string, exitCode: number): ToolResultPart => ({
      type: "tool-result",
      callId,
      exitCode,
      isError: false,
      output: "private",
    });
    const told = retellingOf([
      {
        role: "assistant",
        parts: [{ type: "text", text: "word ".repeat(200) }, call("build"), call("test")],
      },
      { role: "tool", parts: [result("test", 1)] },
      { role: "tool", parts: [result("build", 0)] },
    ]);
    expect(told).toContain("(reported success: bash build) (exit 1: bash test)");
    expect(told).not.toContain("private");
  });

  it("tells the newest part in short, and nothing at all of an empty conversation", () => {
    const long = Array.from({ length: 40 }, (_, index) =>
      textMessage("user", `${index} ${"word ".repeat(200)}`),
    );
    const told = retellingOf([...long, textMessage("assistant", "the last word")]) ?? "";
    expect(told.length).toBeLessThan(9_000);
    expect(told.endsWith("- You: the last word")).toBe(true);
    expect(told).not.toContain("- Keeper: 0 ");
    expect(retellingOf([])).toBeUndefined();
  });
});
