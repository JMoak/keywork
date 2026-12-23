import type { OutsideAgentReport, PlanWindow } from "@keywork/engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentReports,
  agentReportsQuietMs,
  followAgentReports,
} from "./serve-agent-reports.ts";

const week: PlanWindow = { id: "week", label: "This week", usedPercent: 40.2 };
const oneModel: PlanWindow = { id: "big", label: "This week", usedPercent: 71, model: "Big" };

function report(
  windows: readonly PlanWindow[],
  standing: OutsideAgentReport["standing"] = "ready",
): OutsideAgentReport {
  return {
    id: "codex",
    label: "Codex",
    program: "codex",
    standing,
    models: [{ id: "some-model", label: "Some Model", efforts: ["low", "high"] }],
    plan: { windows, readAt: new Date().toISOString() },
  };
}

function followed(first: OutsideAgentReport) {
  let said: Promise<readonly OutsideAgentReport[]> = Promise.resolve([first]);
  let told = 0;
  const reports = followAgentReports({
    agents: { report: () => said },
    changed: () => {
      told += 1;
    },
  });
  opened.push(reports);
  const hears = async (next: Promise<readonly OutsideAgentReport[]>) => {
    said = next;
    await reports.check();
  };
  return { reports, hears, told: () => told };
}

const opened: AgentReports[] = [];

describe("the agents on this machine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    for (const reports of opened.splice(0)) reports.close();
    vi.useRealTimers();
  });

  it("asks again as soon as a program says something new by itself", async () => {
    let says = report([week]);
    let speak = () => {};
    let told = 0;
    const reports = followAgentReports({
      agents: {
        report: async () => [says],
        follow: (listener) => {
          speak = listener;
          return () => {
            speak = () => {};
          };
        },
      },
      changed: () => {
        told += 1;
      },
      quietMs: 0,
    });
    opened.push(reports);
    await reports.check();
    says = report([{ ...week, usedPercent: 55 }]);
    speak();
    await vi.waitFor(() => expect(told).toBe(2));
    expect(reports.latest()?.[0]?.plan?.windows[0]?.usedPercent).toBe(55);
    reports.close();
    speak();
    expect(told).toBe(2);
  });

  it("has what was kept from the last start, and tells of the first new reading", async () => {
    let told = 0;
    const kept = report([week]);
    const reports = followAgentReports({
      agents: { report: async () => [kept], last: () => [kept] },
      changed: () => {
        told += 1;
      },
    });
    opened.push(reports);
    expect(reports.latest()).toEqual([kept]);
    expect(told).toBe(0);
    await reports.check();
    expect(told).toBe(1);
  });

  it("tells of a program or a limit it did not know at once, however lately it told", async () => {
    const { plan: _notYet, ...unread } = report([week]);
    const { hears, told } = followed(unread);
    await hears(Promise.resolve([unread]));
    await hears(Promise.resolve([report([week])]));
    expect(told()).toBe(2);
    await hears(Promise.resolve([report([week]), { ...report([week]), id: "claude" }]));
    expect(told()).toBe(3);
  });

  it("does not go back to what a program said before another had answered", async () => {
    const { plan: _notYet, ...early } = report([week]);
    let known = [early] as OutsideAgentReport[];
    const reports = followAgentReports({
      agents: { report: async () => [early], last: () => known },
      changed: () => undefined,
    });
    opened.push(reports);
    known = [report([week])];
    await reports.check();
    expect(reports.latest()?.[0]?.plan?.windows).toEqual([week]);
  });

  it("tells once a minute at most, and the last change is never lost", async () => {
    const { reports, hears, told } = followed(report([week]));
    expect(reports.latest()).toBeUndefined();
    await reports.check();
    expect(told()).toBe(1);

    await hears(Promise.resolve([report([{ ...week, usedPercent: 41 }])]));
    await hears(Promise.resolve([report([{ ...week, usedPercent: 43 }])]));
    expect(told()).toBe(1);
    expect(reports.latest()?.[0]?.plan?.windows[0]?.usedPercent).toBe(43);

    vi.advanceTimersByTime(agentReportsQuietMs);
    expect(told()).toBe(2);
    vi.advanceTimersByTime(agentReportsQuietMs * 5);
    expect(told()).toBe(2);
  });

  it.each([
    ["part of a percent", report([{ ...week, usedPercent: 40.9 }, oneModel]), 1],
    ["a whole percent of a later limit", report([week, { ...oneModel, usedPercent: 72 }]), 2],
    ["the model a limit is for", report([week, { ...oneModel, model: "Small" }]), 2],
    ["where it stands", report([week, oneModel], "signed-out"), 2],
  ])("weighs a change in %s", async (_what, next, times) => {
    const { reports, hears, told } = followed(report([week, oneModel]));
    await reports.check();
    vi.advanceTimersByTime(agentReportsQuietMs);
    await hears(Promise.resolve([next]));
    expect(told()).toBe(times);
  });

  it("keeps the last reading while a program is slow or fails", async () => {
    const { reports, hears } = followed(report([week]));
    await reports.check();
    await hears(Promise.reject(new Error("it never answered")));
    expect(reports.latest()).toHaveLength(1);

    void hears(new Promise(() => undefined));
    expect(reports.latest()).toHaveLength(1);
  });

  it("carries only what the contract names, whatever else a report holds", async () => {
    const { reports, hears } = followed(report([week]));
    const account = { email: "keeper@example.com", accountId: "acc-1" };
    const [model] = report([week]).models;
    const mode = { id: "own", label: "Your own settings", starting: true };
    await hears(
      Promise.resolve([
        {
          ...report([{ ...oneModel, ...account }]),
          models: model === undefined ? [] : [{ ...model, ...account }],
          modes: [{ ...mode, ...account }],
          ...account,
        },
      ]),
    );

    expect(JSON.stringify(reports.latest())).not.toMatch(/keeper@example|acc-1/);
    expect(reports.latest()?.[0]?.plan?.windows).toEqual([oneModel]);
    expect(reports.latest()?.[0]?.modes).toEqual([mode]);
  });
});
