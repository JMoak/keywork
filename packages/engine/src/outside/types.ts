export type OutsideStanding = "ready" | "missing" | "signed-out" | "unknown";

export interface OutsideModel {
  id: string;
  label: string;
  note?: string;
  efforts: readonly string[];
  startingEffort?: string;
  starting?: boolean;
}

/** How a program decides what it may do and what it asks about, in that program's own words. */
export interface OutsideMode {
  id: string;
  label: string;
  note?: string;
  /** What a conversation is in when nobody chose: the keeper's own settings in that program. */
  starting?: boolean;
}

/** One answer a program offers for one request, in its own words. Its order is the program's. */
export interface AskChoice {
  id: string;
  label: string;
  note?: string;
  verdict: "granted" | "denied";
}

export interface PlanWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt?: string;
  model?: string;
}

export interface PlanReading {
  label?: string;
  windows: readonly PlanWindow[];
  readAt: string;
}

export interface OutsideAgentReport {
  id: string;
  label: string;
  program: string;
  version?: string;
  standing: OutsideStanding;
  detail?: string;
  models: readonly OutsideModel[];
  modes?: readonly OutsideMode[];
  plan?: PlanReading;
}

export interface OutsideAgents {
  report(options?: { fresh?: boolean }): Promise<readonly OutsideAgentReport[]>;
  /**
   * What is known already, without asking. Undefined until some program is known to be ready; one
   * that has not answered yet is then `unknown` with no `detail`.
   */
  last?(): readonly OutsideAgentReport[] | undefined;
  /** Calls the listener when a program said something new. Returns the way to stop. */
  follow?(listener: () => void): () => void;
}

export interface QuestionChoice {
  label: string;
  detail?: string;
}

export interface Question {
  id: string;
  text: string;
  header?: string;
  choices: readonly QuestionChoice[];
  many?: boolean;
  free?: boolean;
}

export type QuestionAnswers = Readonly<Record<string, readonly string[]>>;
