import type { PermissionAsk, Question, ToolCallPart } from "@keywork/engine";
import { describe, expect, it } from "vitest";
import {
  type AskEnding,
  type AskFollower,
  AskQueue,
  type KeptAsk,
  type PendingAsk,
} from "./asks.ts";

function call(callId: string): ToolCallPart {
  return { type: "tool-call", callId, name: "bash", arguments: { command: "git push" } };
}

function following(asks: AskQueue) {
  const heard: string[] = [];
  const follower: AskFollower = {
    asked: (ask: PendingAsk) => heard.push(`asked ${ask.sessionId} ${ask.callId}`),
    settled: (ask: PendingAsk, ending: AskEnding) => heard.push(`${ending} ${ask.callId}`),
  };
  return { heard, unfollow: asks.follow(follower) };
}

describe("following the ask queue", () => {
  it("refuses a reused ID without displacing a question or accepting a stale answer", async () => {
    const asks = new AskQueue();
    const { heard } = following(asks);
    const original = asks.ask("s1", call("same"));
    const collision = asks.ask("s2", call("same"));
    expect(asks.list()).toEqual([expect.objectContaining({ sessionId: "s1" })]);
    expect(await collision).toMatchObject({ approved: false, gate: "headless" });
    expect(asks.answer("same", "denied")).toBe("settled");
    expect(await original).toMatchObject({ approved: false, gate: "user" });
    expect(await asks.ask("s2", call("same"))).toMatchObject({ approved: false, gate: "headless" });
    expect(asks.answer("same", "granted")).toBe("already-settled");
    expect(heard).toEqual(["asked s1 same", "denied same"]);
  });

  it("ignores a decider that comes back after the question it saw is gone", async () => {
    const decision = Promise.withResolvers<boolean>();
    const asks = new AskQueue({ decider: () => decision.promise });
    const original = asks.ask("s1", call("same"));
    asks.close();
    expect(await original).toMatchObject({ carried: true });

    const replacement = asks.ask("s2", call("same"), undefined, false);
    decision.resolve(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(asks.answer("same", "denied")).toBe("settled");
    expect(await replacement).toMatchObject({ approved: false });
  });

  it("hears each ask as it joins the queue and how it left: answered, timed out or closed", async () => {
    const asks = new AskQueue({ timeoutMs: 5 });
    const { heard } = following(asks);
    const granted = asks.ask("s1", call("granted"));
    const denied = asks.ask("s1", call("denied"));
    const closed = asks.ask("s2", call("closed"));
    asks.answer("granted", "granted");
    asks.answer("denied", "denied");
    asks.closeFor("s2");
    await Promise.all([granted, denied, closed]);
    await asks.ask("s3", call("timed-out"));

    expect(heard).toEqual([
      "asked s1 granted",
      "asked s1 denied",
      "asked s2 closed",
      "granted granted",
      "denied denied",
      "lapsed closed",
      "asked s3 timed-out",
      "lapsed timed-out",
    ]);
  });

  it("closes a question as declined, not now, when the turn that asked it is stopped", async () => {
    const asks = new AskQueue();
    const { heard } = following(asks);
    const turn = new AbortController();
    const answer = asks.guardFor("s1").confirm?.(call("waiting"), undefined, turn.signal);

    turn.abort();

    expect(await answer).toEqual({ approved: false, gate: "user", reason: "not-now" });
    expect(asks.list()).toEqual([]);
    expect(asks.answer("waiting", "granted")).toBe("already-settled");
    expect(heard).toEqual(["asked s1 waiting", "denied waiting"]);
  });

  it("hears an ask a decider answered for the keeper, and nothing once unfollowed", async () => {
    const asks = new AskQueue({ decider: async () => ({ approved: true, gate: "headless" }) });
    const { heard, unfollow } = following(asks);
    await asks.ask("s1", call("decided"));
    unfollow();
    const later = asks.ask("s1", call("unheard"));
    asks.close();
    await later;
    expect(heard).toEqual(["asked s1 decided", "granted decided"]);
  });
});

const days: Question = {
  id: "days",
  text: "Which days?",
  choices: [{ label: "Saturdays" }, { label: "Sundays" }],
  many: true,
};
const words: Question = { id: "words", text: "What should the page say?", choices: [] };

function asking(callId: string, questions: readonly Question[]): PermissionAsk {
  const { name: tool, arguments: args } = call(callId);
  return { tool, callId, arguments: args, rule: "default", rules: [], questions };
}

describe("a request an agent program makes", () => {
  const request: PermissionAsk = {
    tool: "bash",
    callId: "p1",
    arguments: { command: "git push" },
    rule: "outside",
    rules: [],
    reason: "it reaches the internet",
    choices: [
      { id: "accept", label: "Allow", verdict: "granted" },
      { id: "cancel", label: "Stop", verdict: "denied" },
    ],
  };

  it("waits for the keeper alone, with the program's reason and answers, and gives back his pick", async () => {
    const asks = new AskQueue({ decider: async () => ({ approved: false, gate: "headless" }) });
    const answered = asks.ask("s1", call("p1"), request);
    await Promise.resolve();
    const { reason, choices } = request;
    expect(asks.list()).toEqual([expect.objectContaining({ callId: "p1", reason, choices })]);

    const answer = (verdict: "granted" | "denied", choice: string) =>
      asks.answer("p1", verdict, "once", {}, undefined, choice);
    expect(answer("granted", "cancel")).toBe("unknown-choice");
    expect(answer("granted", "forever")).toBe("unknown-choice");
    expect(answer("granted", "accept")).toBe("settled");
    expect(await answered).toEqual({
      approved: true,
      gate: "user",
      scope: "once",
      choice: "accept",
    });
  });

  it("takes a verdict alone, and is a plain yes or no once the program is gone", async () => {
    const kept: KeptAsk[] = [];
    const keeping = {
      read: () => [...kept],
      write: (asks: readonly KeptAsk[]) => void kept.splice(0, kept.length, ...asks),
    };
    const before = new AskQueue({ keeping });
    const answered = before.ask("s1", call("p1"), request);
    void before.ask("s1", call("p2"), { ...request, callId: "p2" });
    expect(before.answer("p1", "denied")).toBe("settled");
    expect(await answered).toEqual({ approved: false, gate: "user" });
    before.close();

    const after = new AskQueue({ keeping });
    expect(after.list()).toEqual([
      expect.objectContaining({ callId: "p2", carried: true, reason: request.reason }),
    ]);
    expect(after.list()[0]).not.toHaveProperty("choices");
    after.close();
  });
});

describe("a request that waited through a stop", () => {
  it("is passed over when the keeper goes on without it, and what a running turn asks is not", () => {
    const ended: string[] = [];
    const waited = (callId: string, sessionId: string): KeptAsk => ({
      ...asking(callId, []),
      ...{ sessionId, carried: true, askedAt: new Date().toISOString() },
    });
    const { questions: _none, ...plain } = waited("old", "s1");
    const keeping = { read: () => [plain, { ...plain, callId: "other", sessionId: "s2" }] };
    const asks = new AskQueue({ keeping: { ...keeping, write: () => undefined } });
    asks.follow({
      asked: () => undefined,
      settled: ({ callId }, ending) => void ended.push(`${callId} ${ending}`),
    });
    void asks.ask("s1", call("new"));

    asks.passOver("s1");
    expect(ended).toEqual(["old lapsed"]);
    expect(asks.list().map(({ callId }) => callId)).toEqual(["other", "new"]);
    asks.close();
  });
});

describe("a request that asks the keeper something", () => {
  it("is never answered by a decider, and hands the keeper's answers back", async () => {
    const asks = new AskQueue({ decider: async () => ({ approved: true, gate: "headless" }) });
    const answered = asks.ask("s1", call("q1"), asking("q1", [days, words]));
    await Promise.resolve();
    expect(asks.list()).toEqual([
      expect.objectContaining({ callId: "q1", questions: [days, words] }),
    ]);

    const answers = { days: ["Saturdays", "Sundays"], words: ["Open all weekend."] };
    expect(asks.answer("q1", "granted", "once", {}, answers)).toBe("settled");
    expect(await answered).toEqual({ approved: true, gate: "user", scope: "once", answers });
  });

  it.each([
    ["no answers at all", undefined, "days", '"Which days?" has no answer yet'],
    ["one question left out", { days: ["Sundays"] }, "words", "has no answer yet"],
    ["a blank answer", { days: ["Sundays"], words: ["  "] }, "words", "is empty"],
    ["words where only a choice will do", { days: ["Mondays"] }, "days", "Saturdays, Sundays"],
    ["a question nobody asked", { nights: ["None"] }, "nights", "asks no question called nights"],
    ["an endless answer", { days: ["Sundays"], words: ["a".repeat(4_001)] }, "words", "4000"],
  ])("stays open when it gets %s", (_what, answers, question, sentence) => {
    const asks = new AskQueue();
    void asks.ask("s1", call("q1"), asking("q1", [days, words]));

    expect(asks.answer("q1", "granted", "once", {}, answers)).toEqual({
      question,
      error: expect.stringContaining(sentence),
    });
    expect(asks.list()).toHaveLength(1);
    asks.close();
  });

  it("takes one choice unless several are allowed, and one answer in the keeper's own words", () => {
    const asks = new AskQueue();
    const one: Question = { ...days, many: false };
    const open: Question = { ...days, free: true };
    void asks.ask("s1", call("one"), asking("one", [one]));
    void asks.ask("s1", call("open"), asking("open", [open]));

    expect(
      asks.answer("one", "granted", "once", {}, { days: ["Saturdays", "Sundays"] }),
    ).toMatchObject({ error: '"Which days?" takes one answer' });
    expect(asks.answer("open", "granted", "once", {}, { days: ["Mondays", "Fridays"] })).toEqual({
      question: "days",
      error: '"Which days?" takes one answer in your own words',
    });
    expect(asks.answer("open", "granted", "once", {}, { days: ["Sundays", "Holidays"] })).toBe(
      "settled",
    );
  });

  it("can be declined without an answer, and a plain request takes none", async () => {
    const asks = new AskQueue();
    const declined = asks.ask("s1", call("q1"), asking("q1", [days]));
    void asks.ask("s1", call("plain"));

    expect(asks.answer("q1", "denied", "once", { reason: "not-now" })).toBe("settled");
    expect(await declined).toEqual({ approved: false, gate: "user", reason: "not-now" });
    expect(asks.answer("plain", "granted", "once", {}, { days: ["Sundays"] })).toBe("no-questions");
  });

  it("is declined with everything else a session waits for when the keeper stops its work", async () => {
    const asks = new AskQueue();
    const stopped = asks.ask("s1", call("q1"), asking("q1", [days]));
    void asks.ask("s2", call("other"));

    asks.stopFor("s1");

    expect(await stopped).toEqual({ approved: false, gate: "user", reason: "not-now" });
    expect(asks.list().map(({ callId }) => callId)).toEqual(["other"]);
    asks.close();
  });
});
