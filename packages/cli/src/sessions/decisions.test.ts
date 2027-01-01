import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  childDirFor,
  type JournalEvent,
  type Message,
  recordJournalEvent,
  SessionStore,
  waitingThroughTheStop,
} from "@keywork/engine";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { sessionsCommand } from "./command.ts";
import {
  decisionExportCaps,
  exportToolDecisions,
  type ToolDecisionRecord,
  toolDecisionSchema,
  toolDecisionsOf,
} from "./decisions.ts";

const tempDir = scratchDirs("keywork-session-decisions-");

interface Session {
  dir: string;
  cwd: string;
  store: SessionStore;
}

async function newSession(): Promise<Session> {
  const dir = await tempDir();
  const cwd = join(dir, "work");
  const store = await SessionStore.create(join(dir, "s1.jsonl"), cwd);
  return { dir, cwd, store };
}

async function called(store: SessionStore, callId: string, name: string, args: unknown) {
  const message: Message = {
    role: "assistant",
    parts: [{ type: "tool-call", callId, name, arguments: args }],
  };
  await store.append(message);
}

async function finished(
  store: SessionStore,
  callId: string,
  isError: boolean,
  output = isError ? "failed" : "ok",
) {
  await store.append({
    role: "tool",
    parts: [{ type: "tool-result", callId, output, isError }],
  });
}

async function journaled(store: SessionStore, ...events: JournalEvent[]) {
  for (const event of events) await recordJournalEvent(store, event);
}

function askFor(callId: string, tool = "bash"): JournalEvent {
  return {
    type: "permission_ask",
    ask: {
      tool,
      callId,
      rule: "default",
      rules: [{ action: "bash", resource: "git status *", effect: "allow" }],
    },
  };
}

function decided(
  decision: Extract<JournalEvent, { type: "permission_decision" }>["decision"],
): JournalEvent {
  return { type: "permission_decision", decision };
}

function onlyRecord(store: SessionStore, home = "/nowhere"): ToolDecisionRecord {
  const records = toolDecisionsOf(store, { secrets: [], home, rootSession: store.header.id });
  expect(records).toHaveLength(1);
  return records[0] as ToolDecisionRecord;
}

describe("tool decisions from a session journal", () => {
  it("keeps a person's answer off a later command with the same call ID", async () => {
    const { store } = await newSession();
    for (const [callId, command, verdict] of [
      ["call_0", "notes list", "granted"],
      ["distinct", "notes show", "granted"],
      ["call_0", "notes archive", "denied"],
    ] as const) {
      await called(store, callId, "bash", { command });
      await journaled(
        store,
        askFor(callId),
        decided({ tool: "bash", callId, verdict, gate: "user", asked: true }),
      );
      await finished(store, callId, verdict === "denied");
    }

    expect(onlyRecord(store)).toMatchObject({
      callId: "distinct",
      subject: { command: "notes show" },
      answer: { by: "person", verdict: "granted" },
      result: { isError: false },
    });
  });

  it("exports an answered ask with the facts keywork computed about the command", async () => {
    const { store } = await newSession();
    await called(store, "c1", "bash", { command: "git status && rm -rf build" });
    await journaled(
      store,
      askFor("c1"),
      decided({
        tool: "bash",
        callId: "c1",
        verdict: "granted",
        gate: "user",
        scope: "once",
        asked: true,
      }),
    );
    await finished(store, "c1", false);

    const record = onlyRecord(store);

    expect(record).toMatchObject({
      schema: toolDecisionSchema,
      session: store.header.id,
      rootSession: store.header.id,
      callId: "c1",
      tool: "bash",
      subject: {
        kind: "command",
        command: "git status && rm -rf build",
        truncated: false,
        parts: 2,
        destructive: true,
        opaque: false,
      },
      ask: { rule: "default", grantable: true },
      answer: { verdict: "granted", gate: "user", scope: "once", by: "person" },
      result: { isError: false },
    });
    expect(record.answer.afterMs).toBeGreaterThanOrEqual(0);
  });

  it("tells a standing grant apart from a person's answer", async () => {
    const { store } = await newSession();
    await called(store, "c1", "bash", { command: "git status" });
    await journaled(
      store,
      decided({
        tool: "bash",
        callId: "c1",
        verdict: "granted",
        gate: "user",
        scope: "session",
        asked: false,
      }),
    );

    const record = onlyRecord(store);

    expect(record.answer.by).toBe("grant");
    expect(record.ask).toBeUndefined();
  });

  it("keeps a carried denial and an ordinary headless refusal distinct", async () => {
    const { store } = await newSession();
    for (const callId of ["refused", "waiting"]) {
      await called(store, callId, "write", { path: "a", content: "one" });
      await journaled(
        store,
        askFor(callId, "write"),
        decided({ tool: "write", callId, verdict: "denied", gate: "headless", asked: true }),
      );
      await finished(store, callId, true, callId === "waiting" ? waitingThroughTheStop : "refused");
    }
    const answer = {
      tool: "write",
      callId: "waiting",
      verdict: "denied",
      reason: "not-now",
    } as const;
    await journaled(store, decided({ ...answer, gate: "user", asked: true }));
    await store.appendCreatureReport("declined", { kind: "answer", ...answer }, "frame");

    const records = toolDecisionsOf(store, { secrets: [], rootSession: "r" });
    expect(records).toMatchObject([
      { callId: "refused", answer: { by: "headless" } },
      { callId: "waiting", answer: { by: "person", reason: "not-now" } },
    ]);
  });

  it("exports a carried approval before its answer frame without reporting a failed write", async () => {
    const { store } = await newSession();
    const call = { tool: "write", callId: "pending", asked: true };
    await called(store, call.callId, call.tool, { path: "a", content: "one" });
    await journaled(
      store,
      askFor(call.callId, call.tool),
      decided({ ...call, gate: "headless", verdict: "denied" }),
    );
    await finished(store, call.callId, true, waitingThroughTheStop);
    await journaled(store, decided({ ...call, gate: "user", verdict: "granted", scope: "once" }));

    const row = onlyRecord(store);
    expect(row.answer).toMatchObject({ by: "person", verdict: "granted" });
    expect(row).not.toHaveProperty("result");
  });

  it("declines to infer a covered write from its path or choose between competing retries", async () => {
    const { store } = await newSession();
    const grant = (callId: string) =>
      decided({
        callId,
        tool: "write",
        gate: "user",
        verdict: "granted",
        asked: true,
        scope: "once",
      });
    await called(store, "first", "write", { path: "a", content: "one" });
    await journaled(store, askFor("first", "write"));
    await finished(store, "first", true, waitingThroughTheStop);
    await journaled(store, grant("first"));
    await store.appendCreatureReport(
      "continue",
      { kind: "answer", tool: "write", callId: "first", verdict: "granted" },
      "frame",
    );
    await store.append({ role: "user", parts: [{ type: "text", text: "continue" }] });
    const sources = () =>
      toolDecisionsOf(store, { secrets: [], rootSession: "r" }).map((row) => row.answer.by);
    await called(store, "changed", "write", { path: "a", content: "two" });
    await journaled(store, grant("changed"));
    expect(sources()).toEqual(["person", "unknown"]);

    await called(store, "retry", "write", { content: "one", path: "a" });
    await journaled(store, grant("retry"));
    expect(sources()).toEqual(["person", "unknown", "grant"]);

    await called(store, "competing", "write", { path: "a", content: "one" });
    await journaled(store, grant("competing"));
    expect(sources()).toEqual(["person", "unknown", "unknown", "unknown"]);
  });

  it("never credits the keeper with what the agent program's own settings allowed", async () => {
    const { store } = await newSession();
    await called(store, "c1", "bash", { command: "git status" });
    await journaled(
      store,
      decided({ tool: "bash", callId: "c1", verdict: "granted", gate: "outside", asked: false }),
    );

    expect(onlyRecord(store).answer).toMatchObject({ gate: "outside", by: "program" });
  });

  it("reads decisions journaled before keywork recorded whether it asked", async () => {
    const { store } = await newSession();
    const legacy = [
      { callId: "once", gate: "user", verdict: "granted", scope: "once" },
      { callId: "remembered", gate: "user", verdict: "granted", scope: "session" },
      { callId: "refused", gate: "user", verdict: "denied" },
      { callId: "fallback", gate: "default", verdict: "granted" },
      { callId: "nobody", gate: "headless", verdict: "denied" },
    ] as const;
    for (const { callId, ...decision } of legacy) {
      await called(store, callId, "bash", { command: "make" });
      await journaled(store, decided({ tool: "bash", callId, ...decision }));
    }

    const by = toolDecisionsOf(store, { secrets: [], rootSession: "r" }).map((record) => [
      record.callId,
      record.answer.by,
    ]);

    expect(by).toEqual([
      ["once", "person"],
      ["remembered", "unknown"],
      ["refused", "person"],
      ["fallback", "rule"],
      ["nobody", "headless"],
    ]);
  });

  it("scrubs secrets from commands and call arguments before they leave keywork", async () => {
    const { store } = await newSession();
    await called(store, "c1", "bash", {
      command:
        'API_KEY=abc123 $env:GH_TOKEN = "t0k3n" curl -H "Authorization: Bearer abcdefghijkl" https://u:p4ss@host/ --data plainsecretvalue',
    });
    await called(store, "c2", "search__query", { token: "raw-token", query: "tests" });
    await journaled(
      store,
      decided({ tool: "bash", callId: "c1", verdict: "denied", gate: "user", asked: true }),
      decided({
        tool: "search__query",
        callId: "c2",
        verdict: "denied",
        gate: "user",
        asked: true,
      }),
    );

    const exported = JSON.stringify(
      toolDecisionsOf(store, {
        secrets: [{ name: "DEPLOY", value: "plainsecretvalue" }],
        rootSession: "r",
      }),
    );

    for (const secret of [
      "abc123",
      "t0k3n",
      "abcdefghijkl",
      "p4ss",
      "plainsecretvalue",
      "raw-token",
    ]) {
      expect(exported).not.toContain(secret);
    }
    expect(exported).toContain("tests");
    expect(exported).toContain("‹redacted:assignment›");
  });

  it("counts what was shown without exporting a note, caption or feed line", async () => {
    const { store } = await newSession();
    const text = "words from a private file";
    await called(store, "c1", "show", {
      what: [
        { kind: "note", ref: text.repeat(60), title: text, mark: { text } },
        { kind: "note", ref: text },
        { kind: "pane", ref: text },
        { kind: "pane", ref: "shell" },
        { kind: "pane", ref: "screen" },
        { kind: text },
        { kind: "__proto__", ref: text },
        { kind: "constructor" },
        null,
      ],
      say: text,
      why: text,
    });
    await journaled(
      store,
      decided({ tool: "show", callId: "c1", verdict: "granted", gate: "user", asked: true }),
    );

    const record = onlyRecord(store);
    expect(JSON.stringify(record).includes(text)).toBe(false);
    expect(record.subject).toEqual({
      kind: "call",
      arguments: JSON.stringify({
        what: { note: 2, pane: 1, terminal: 1, screen: 1, unknown: 4 },
        say: true,
      }),
      truncated: true,
    });
  });

  it("withholds short conversation and file bodies even from denied or malformed calls", async () => {
    const { store } = await newSession();
    const text = "private contents";
    const calls = {
      show: { say: text },
      arrange: {
        panes: [text, "another pane"],
        mark: { [text]: { text }, constructor: text, "another pane": null },
        signal: { [text]: "critical", "another pane": null },
        why: text,
      },
      withdraw: { id: ["all"], except: [text, "another pane"] },
      message: { to: text, node: text, text },
      delegate: { title: text, bot: text, prompt: text },
      schedule: {
        note: text,
        tools: text,
        grants: [{ action: "read", resource: text }, { action: "write", resource: text }, null],
      },
      skill_create: { name: text, description: text, body: text },
      skill_rewrite: { name: text, body: text },
      skill_patch: { oldText: text, newText: text },
      write: { content: text },
      edit: { path: null, oldText: text, newText: text },
    };
    for (const [tool, args] of Object.entries(calls)) {
      await called(store, tool, tool, args);
      await journaled(
        store,
        decided({ tool, callId: tool, verdict: "denied", gate: "user", asked: true }),
      );
    }

    const records = toolDecisionsOf(store, { secrets: [], rootSession: store.header.id });
    expect(records).toHaveLength(Object.keys(calls).length);
    const facts = new Map<string, unknown>();
    for (const record of records) {
      expect(JSON.stringify(record).includes(text), record.tool).toBe(false);
      expect(record.subject).toMatchObject({ kind: "call", truncated: true });
      if (record.subject.kind === "call")
        facts.set(record.tool, JSON.parse(record.subject.arguments));
    }
    expect(facts.get("arrange")).toMatchObject({ all: false, named: 2, marks: 3, signals: 2 });
    expect(facts.get("withdraw")).toEqual({ all: true, named: 0, except: 2 });
    expect(facts.get("schedule")).toEqual({ recurring: false, check: false, grants: 2 });
  });

  it("caps a long command and says so", async () => {
    const { store } = await newSession();
    await called(store, "c1", "bash", { command: `echo ${"a b ".repeat(2_000)}` });
    await journaled(
      store,
      decided({ tool: "bash", callId: "c1", verdict: "granted", gate: "user", asked: true }),
    );

    const { subject } = onlyRecord(store);

    expect(subject).toMatchObject({ kind: "command", truncated: true });
    expect(subject.kind === "command" && subject.command.length).toBe(decisionExportCaps.command);
  });

  it("places paths against the session's folder and hides the home directory", async () => {
    const { dir, cwd, store } = await newSession();
    const home = join(dir, "home");
    await called(store, "inside", "write", { path: "src/a.ts", content: "one\ntwo\nthree\n" });
    await called(store, "home", "edit", {
      path: join(home, "notes", "todo.md"),
      oldText: "a\nb",
      newText: "c",
      replaceAll: true,
    });
    await called(store, "elsewhere", "write", { path: join(dir, "other", "x.ts"), content: "" });
    for (const callId of ["inside", "home", "elsewhere"]) {
      await journaled(
        store,
        decided({ tool: "write", callId, verdict: "denied", gate: "user", asked: true }),
      );
    }

    const subjects = toolDecisionsOf(store, { secrets: [], home, rootSession: "r" }).map(
      (record) => record.subject,
    );

    expect(subjects).toEqual([
      {
        kind: "path",
        path: "src/a.ts",
        insideWorkspace: true,
        change: { kind: "write", lines: 3 },
      },
      {
        kind: "path",
        path: "~/notes/todo.md",
        insideWorkspace: false,
        change: { kind: "edit", removedLines: 2, addedLines: 1, replaceAll: true },
      },
      {
        kind: "path",
        path: join(dir, "other", "x.ts").split("\\").join("/"),
        insideWorkspace: false,
        change: { kind: "write", lines: 0 },
      },
    ]);
    expect(cwd).not.toBe(home);
  });

  it("never exports file text, only its size", async () => {
    const { store } = await newSession();
    await called(store, "c1", "write", { path: "a.ts", content: "const secretPlan = 1;\n" });
    await journaled(
      store,
      decided({ tool: "write", callId: "c1", verdict: "granted", gate: "user", asked: true }),
    );

    expect(JSON.stringify(onlyRecord(store))).not.toContain("secretPlan");
  });

  it("skips decisions that answered no tool call of the agent's", async () => {
    const { store } = await newSession();
    await journaled(
      store,
      decided({ tool: "user-shell", callId: "user-shell-1", verdict: "granted", gate: "trusted" }),
    );

    expect(toolDecisionsOf(store, { secrets: [], rootSession: "r" })).toEqual([]);
  });
});

describe("exportToolDecisions", () => {
  it("walks every session in the folder and the children they delegated to", async () => {
    const { dir, store } = await newSession();
    await called(store, "c1", "bash", { command: "make" });
    await journaled(
      store,
      decided({ tool: "bash", callId: "c1", verdict: "granted", gate: "user", asked: true }),
    );
    await mkdir(childDirFor(store.file), { recursive: true });
    const child = await SessionStore.create(join(childDirFor(store.file), "child.jsonl"), dir);
    await called(child, "k1", "bash", { command: "make test" });
    await journaled(
      child,
      decided({ tool: "bash", callId: "k1", verdict: "denied", gate: "user", asked: true }),
    );

    const exported = await exportToolDecisions(dir, { secrets: [] });

    expect(exported.sessions).toBe(2);
    expect(exported.records.map((record) => [record.session, record.rootSession])).toEqual([
      [store.header.id, store.header.id],
      [child.header.id, store.header.id],
    ]);
  });
});

describe("keywork sessions decisions", () => {
  async function folderWithOneDecision(): Promise<string> {
    const { dir, store } = await newSession();
    await called(store, "c1", "bash", { command: "make" });
    await journaled(
      store,
      decided({ tool: "bash", callId: "c1", verdict: "granted", gate: "user", asked: true }),
    );
    return dir;
  }

  it("prints one JSON record per line", async () => {
    const dir = await folderWithOneDecision();
    const printed: string[] = [];

    const code = await sessionsCommand(["decisions"], dir, {
      print: (line) => printed.push(line),
      env: {},
    });

    expect(code).toBe(0);
    expect(printed).toHaveLength(1);
    expect(JSON.parse(printed[0] ?? "")).toMatchObject({
      schema: toolDecisionSchema,
      callId: "c1",
    });
  });

  it("writes the records to a file the user names, relative to their folder", async () => {
    const dir = await folderWithOneDecision();
    const printed: string[] = [];

    await sessionsCommand(["decisions"], dir, {
      print: (line) => printed.push(line),
      out: "decisions.jsonl",
      cwd: dir,
      env: {},
    });

    const lines = (await readFile(join(dir, "decisions.jsonl"), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(printed).toEqual([
      `exported 1 decision from 1 session → ${join(dir, "decisions.jsonl")}`,
    ]);
  });
});
