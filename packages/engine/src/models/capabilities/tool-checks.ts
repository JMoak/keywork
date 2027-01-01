import { unknownCapability } from "./record.ts";
import type { CapabilityRecord, Probed } from "./types.ts";

export type ToolCheckAnswer =
  | { kind: "tool_calls" }
  | { kind: "content"; text: string }
  | { kind: "refused"; status: number }
  | { kind: "undecided"; why: string };

export const toolCheckRestMs = 60_000;

export class RetiredToolCheckError extends Error {
  constructor() {
    super("the server changed before the capability check finished");
  }
}

export class ToolCallChecks {
  private readonly asking = new Map<string, Promise<ToolCheckAnswer>>();
  private readonly undecided = new Map<string, { why: string; askAgainAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  ask(
    root: string,
    model: string,
    check: () => Promise<ToolCheckAnswer>,
  ): Promise<ToolCheckAnswer> {
    const key = keyOf(root, model);
    const running = this.asking.get(key);
    if (running !== undefined) return running;
    const asked: Promise<ToolCheckAnswer> = check()
      .then((answer) => {
        if (this.asking.get(key) !== asked) throw new RetiredToolCheckError();
        return this.settle(key, answer);
      })
      .finally(() => {
        if (this.asking.get(key) === asked) this.asking.delete(key);
      });
    this.asking.set(key, asked);
    return asked;
  }

  forget(root: string): void {
    const prefix = keyOf(root, "");
    for (const key of this.asking.keys()) if (key.startsWith(prefix)) this.asking.delete(key);
    for (const key of this.undecided.keys()) if (key.startsWith(prefix)) this.undecided.delete(key);
  }

  isAsking(root: string, model: string): boolean {
    return this.asking.has(keyOf(root, model));
  }

  resting(root: string, model: string): boolean {
    const undecided = this.undecided.get(keyOf(root, model));
    return undecided !== undefined && this.now() < undecided.askAgainAt;
  }

  findingFor(root: string, model: string): string | undefined {
    const key = keyOf(root, model);
    if (this.asking.has(key)) return beingAsked;
    const undecided = this.undecided.get(key);
    return undecided === undefined ? undefined : undecidedFinding(undecided.why);
  }

  private settle(key: string, answer: ToolCheckAnswer): ToolCheckAnswer {
    if (answer.kind === "undecided") {
      this.undecided.set(key, { why: answer.why, askAgainAt: this.now() + toolCheckRestMs });
    } else {
      this.undecided.delete(key);
    }
    return answer;
  }
}

export type ToolCheckStanding = "asking" | "undecided";

export function toolCheckStanding(tools: Probed<boolean>): ToolCheckStanding | undefined {
  if (tools.known) return undefined;
  if (tools.reason === beingAsked) return "asking";
  return tools.reason.startsWith(notAnsweredYetLead) ? "undecided" : undefined;
}

export function toolCheckFinding(tools: Probed<boolean>): string | undefined {
  if (tools.known || toolCheckStanding(tools) === undefined) return undefined;
  return tools.reason;
}

export function withToolCheckFinding(
  record: CapabilityRecord,
  finding: string | undefined,
): CapabilityRecord {
  if (finding === undefined || record.tools.known) return record;
  return { ...record, tools: unknownCapability(finding) };
}

export function undecidedFinding(why: string): string {
  return `${notAnsweredYetLead} (${why}; it is asked again shortly)`;
}

const beingAsked = "is being asked whether it can use tools";

const notAnsweredYetLead = "has not answered yet whether it can use tools";

function keyOf(root: string, model: string): string {
  return `${root}|${model}`;
}
