import { expect, it } from "vitest";
import { Agent } from "../agent.ts";
import { MockProvider } from "../mock-provider.ts";
import { toolScope } from "../tools/confine.ts";
import { OutsideConversations, type OutsideSeat } from "./turns.ts";

it("steers only to the working program, model and session that received the turn", async () => {
  const held = new OutsideConversations({ notice: () => undefined });
  const heard: string[] = [];
  let moved: ((mode: string) => void) | undefined;
  const notesRead: string[] = [];
  let working = false;
  let current = "kept";
  const seat = (program: string, model: string): OutsideSeat => ({
    sessionId: "one",
    place: { scope: toolScope(process.cwd()) },
    command: () => ({ name: program, file: program, args: [] }),
    settings: async () => ({ model }),
    instructions: async () => "",
    notes: async () => {
      notesRead.push(program);
      return undefined;
    },
    modeMoved: async (mode) => {
      heard.push(`mode of ${program}: ${mode}`);
    },
    earlier: () => [],
    tools: () => [],
    remembered: () => current,
    remember: async (session) => {
      current = session;
    },
    dialect: {
      id: program,
      label: program,
      program,
      look: async () => ({ standing: "ready", models: [], modes: [] }),
      open: async ({ stage, modeMoved }) => {
        moved = modeMoved;
        return {
          session: current,
          working: () => working,
          leftRunning: () => false,
          helpersOut: () => 0,
          stopHelpers: async () => false,
          say: async ({ text }, settings) => {
            heard.push(`said to ${program}/${settings.model}: ${text}`);
            stage.ended({ outcome: "completed" });
          },
          steer: async ({ text }) => {
            heard.push(`steered to ${program}: ${text}`);
            stage.ended({ outcome: "completed" });
            return true;
          },
          interrupt: async () => {
            heard.push("interrupted");
          },
          close: async () => {
            heard.push("closed");
          },
          kill: async () => {
            heard.push("killed");
          },
        };
      },
    },
  });
  const send = (program: string, model: string, text: string) =>
    new Agent({ provider: new MockProvider([]), turns: held.turnsFor(seat(program, model)) }).send(
      text,
    );
  try {
    await send("one", "first", "a");
    await send("one", "next", "b");
    working = true;
    await expect(send("two", "next", "c")).rejects.toThrow("still working");
    await expect(
      new Agent({ provider: new MockProvider([]), turns: held.turnsFor(seat("two", "next")) }).send(
        "old news",
        { origin: { kind: "program", agent: "one" } },
      ),
    ).rejects.toThrow("different program");
    moved?.("known");
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const later = new Agent({
      provider: new MockProvider([]),
      turns: held.turnsFor({
        ...seat("two", "next"),
        settings: async () => {
          checking.resolve();
          await release.promise;
          return { model: "next" };
        },
      }),
    });
    const pending = later.send("cancel before dispatch");
    await checking.promise;
    later.interrupt();
    release.resolve();
    await pending;
    await expect(send("one", "first", "d")).rejects.toThrow("still working");
    current = "other";
    await expect(send("one", "next", "e")).rejects.toThrow("still working");
    current = "kept";
    await send("one", "next", "f");
    working = false;
    await send("two", "next", "g");
    expect(notesRead).toEqual(["one", "one", "one", "two"]);
    expect(heard).toEqual([
      "said to one/first: a",
      "said to one/next: b",
      "mode of one: known",
      "steered to one: f",
      "closed",
      "said to two/next: g",
    ]);
  } finally {
    await held.close();
  }
});
