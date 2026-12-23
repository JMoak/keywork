import type { Permit, ToolOutcome } from "../agent.ts";
import type { ChildOutcome } from "../bus.ts";
import type { ImagePart, Usage } from "../messages.ts";
import type { Tool, ToolPreview } from "../tools.ts";
import type { ProgramCommand } from "./program.ts";
import type { OutsidePlace } from "./tools.ts";
import type { AskChoice, OutsideAgentReport, PlanReading, Question } from "./types.ts";

export interface OutsideDialect {
  readonly id: string;
  readonly label: string;
  readonly program: string;
  open(opening: LinkOpening): Promise<OutsideLink>;
  look(looking: LinkLooking): Promise<OutsideSighting>;
}

export interface LinkLooking {
  readonly command: ProgramCommand;
  readonly cwd: string;
  readonly answerMs: number;
  readonly notice: (text: string) => void;
}

export interface LinkOpening extends LinkLooking {
  readonly place: OutsidePlace;
  readonly instructions: string;
  readonly tools: readonly Tool[];
  readonly settings: TurnSettings;
  readonly resume?: string | undefined;
  readonly signal: AbortSignal;
  readonly stage: OutsideStage;
  /** Where helpers that outlive the reply that sent them do their steps and ask for what they need. */
  readonly backstage: OutsideStage;
  ended(reason: Error): void;
  planRead(plan: PlanReading): void;
  /** The program went to another of its modes by itself, or by an answer the keeper gave it. */
  modeMoved(mode: string): void;
  /**
   * The program began to work by itself, for the reason it gave. Answers whether anyone will listen;
   * if not, what it does is kept for the keeper's next message.
   */
  wentOn(why: string | undefined): boolean;
}

export interface TurnSettings {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** An `OutsideMode` id. Left out, the program follows the keeper's own settings for it. */
  readonly mode?: string | undefined;
}

/** What a program says about a request it makes: why, and the answers it takes. */
export interface OutsideRequest {
  readonly reason?: string | undefined;
  /** Left out, the request is a plain yes or no. */
  readonly choices?: readonly AskChoice[] | undefined;
  /** Raised when the program no longer waits for an answer, so that the question closes. */
  readonly withdrawn?: AbortSignal | undefined;
}

export interface OutsideWords {
  readonly text: string;
  readonly images: readonly ImagePart[];
}

/** Anthropic's API refuses a text block with nothing in it, so pictures sent alone go alone. */
export function picturesOnly({ text, images }: OutsideWords): boolean {
  return text.trim() === "" && images.length > 0;
}

export interface OutsideLink {
  readonly session: string;
  working(): boolean;
  leftRunning(): boolean;
  /** How many helpers it sent off are still at work, whether or not its own reply is over. */
  helpersOut(): number;
  /** Stops the helpers that are still at work, and answers whether there were any. */
  stopHelpers(): Promise<boolean>;
  say(words: OutsideWords, settings: TurnSettings): Promise<void>;
  steer(words: OutsideWords): Promise<boolean>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
  kill(): Promise<void>;
}

export interface OutsideSighting extends Omit<OutsideAgentReport, "id" | "label" | "program"> {
  /** A plan that takes long to read follows by itself, so that nobody waits for the rest. */
  readonly planLater?: Promise<PlanReading | undefined> | undefined;
}

export class SessionUnknownError extends Error {
  constructor(readonly session: string) {
    super("the agent program no longer has this conversation");
    this.name = "SessionUnknownError";
  }
}

export interface OutsideStage {
  said(text: string, piece: string): void;
  thought(text: string, piece: string): void;
  started(call: VendorCall): void;
  printed(id: string, chunk: string): void;
  finished(id: string, result: VendorResult): void;
  replied(usage: Usage): void;
  helperStarted(id: string, title: string): void;
  /** The helper works on after the reply that sent it is over. */
  helperSentOff(id: string): void;
  helperFinished(id: string, outcome: ChildOutcome, usage: Usage): void;
  noticed(text: string): void;
  permit(ids: readonly string[], request?: OutsideRequest): Promise<Permit>;
  question(id: string, questions: readonly Question[], withdrawn?: AbortSignal): Promise<Permit>;
  run(id: string, name: string, args: unknown): Promise<ToolOutcome>;
  ended(ending: VendorEnding): void;
}

export interface VendorCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
  readonly changes: boolean;
  readonly onlyReads?: boolean;
  readonly untold?: boolean;
  preview?(): Promise<ToolPreview | undefined>;
}

export interface VendorResult {
  readonly output: string;
  readonly isError: boolean;
  readonly ran: boolean;
  readonly exitCode?: number;
}

export type VendorEnding =
  | { readonly outcome: "completed" }
  | { readonly outcome: "interrupted" }
  | { readonly outcome: "failed"; readonly error: Error };
