import type { Permit, ToolOutcome } from "../agent.ts";
import type { ChildOutcome } from "../bus.ts";
import type { Usage } from "../messages.ts";
import type {
  OutsideRequest,
  OutsideStage,
  VendorCall,
  VendorEnding,
  VendorResult,
} from "./dialect.ts";
import type { TurnScribe } from "./scribe.ts";
import type { Question } from "./types.ts";

export class Stage implements OutsideStage {
  private readonly waiting: Cue[] = [];
  private scribe: TurnScribe | undefined;
  private playing = false;

  attach(scribe: TurnScribe): void {
    this.scribe = scribe;
    void this.play();
  }

  detach(scribe: TurnScribe): void {
    if (this.scribe === scribe) this.scribe = undefined;
  }

  forgetEnding(): void {
    const kept = this.waiting.filter((cue) => cue.ends !== true);
    this.waiting.splice(0, this.waiting.length, ...kept);
  }

  said(text: string, piece: string): void {
    this.cue((scribe) => scribe.said(text, piece));
  }

  thought(text: string, piece: string): void {
    this.cue((scribe) => scribe.thought(text, piece));
  }

  started(call: VendorCall): void {
    this.cue((scribe) => scribe.started(call));
  }

  printed(id: string, chunk: string): void {
    this.cue((scribe) => scribe.printed(id, chunk));
  }

  finished(id: string, result: VendorResult): void {
    this.cue((scribe) => scribe.finished(id, result));
  }

  replied(usage: Usage): void {
    this.cue((scribe) => scribe.replied(usage));
  }

  helperStarted(id: string, title: string): void {
    this.cue((scribe) => scribe.helperStarted(id, title));
  }

  helperSentOff(id: string): void {
    this.cue((scribe) => scribe.helperSentOff(id));
  }

  helperFinished(id: string, outcome: ChildOutcome, usage: Usage): void {
    this.cue((scribe) => scribe.helperFinished(id, outcome, usage));
  }

  noticed(text: string): void {
    this.cue((scribe) => scribe.noticed(text));
  }

  permit(ids: readonly string[], request?: OutsideRequest): Promise<Permit> {
    return this.answered((scribe) => scribe.permit(ids, request));
  }

  question(id: string, questions: readonly Question[], withdrawn?: AbortSignal): Promise<Permit> {
    return this.answered((scribe) => scribe.question(id, questions, withdrawn));
  }

  run(id: string, name: string, args: unknown): Promise<ToolOutcome> {
    return this.answered((scribe) => scribe.run(id, name, args));
  }

  ended(ending: VendorEnding): void {
    this.waiting.push({ play: (scribe) => scribe.ended(ending), ends: true });
    void this.play();
  }

  private answered<Answer>(ask: (scribe: TurnScribe) => Promise<Answer>): Promise<Answer> {
    return new Promise((resolve, reject) => {
      this.cue((scribe) => void ask(scribe).then(resolve, reject));
    });
  }

  private cue(play: Cue["play"]): void {
    this.waiting.push({ play });
    void this.play();
  }

  private async play(): Promise<void> {
    if (this.playing) return;
    this.playing = true;
    try {
      for (let next = this.next(); next !== undefined; next = this.next()) {
        const { scribe, cue } = next;
        await settledBy(scribe, () => cue.play(scribe));
      }
    } finally {
      this.playing = false;
    }
  }

  private next(): { scribe: TurnScribe; cue: Cue } | undefined {
    const { scribe } = this;
    if (scribe === undefined || scribe.over) return undefined;
    const cue = this.waiting.shift();
    return cue === undefined ? undefined : { scribe, cue };
  }
}

interface Cue {
  play(scribe: TurnScribe): void | Promise<void>;
  readonly ends?: true;
}

async function settledBy(scribe: TurnScribe, play: () => void | Promise<void>): Promise<void> {
  try {
    await play();
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    await scribe.ended({ outcome: "failed", error }).catch(() => scribe.fail(error));
  }
}
