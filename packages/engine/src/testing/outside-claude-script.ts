/** What the fake Claude program does, turn by turn, and which way it behaves where versions may differ. */
export interface ClaudeScript {
  readonly turns: readonly (readonly ClaudeStep[])[];
  readonly account?: Readonly<Record<string, unknown>> | null;
  readonly paysWithKey?: string;
  readonly startsIn?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly usage?: Readonly<Record<string, unknown>>;
  readonly usageAfterMs?: number;
  readonly silent?: readonly string[];
  readonly unsupported?: readonly string[];
  readonly deaf?: true;
  readonly staysAfterGoodbye?: true;
  readonly lostSessionSaid?: "in a result" | "on stderr";
  readonly beginsATurn?: "without a replay";
  readonly takesUpSteering?: "in a turn of its own" | "without a replay";
  readonly keepsQueueAtStop?: true;
  readonly endsAStoppedTurn?: "once its answer was read";
  readonly goesOnByItselfAfter?: number;
  readonly saysItWentOn?: "once spoken to";
  readonly hearsOfLentTools?: "in its config" | "in the greeting" | "nowhere";
  readonly forbidsBypass?: true;
}

export interface ClaudeTool {
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly asks?: ClaudeAsk | false;
  readonly output?: string;
  readonly fails?: string;
  readonly about?: Readonly<Record<string, unknown>>;
  readonly leftOpen?: true;
  readonly usage?: ClaudeCount;
}

export interface ClaudeAsk {
  readonly suggestions?: readonly unknown[];
  readonly reason?: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly withdrawn?: true;
}

export interface ClaudeHelper {
  readonly about: string;
  readonly does?: ClaudeTool;
  readonly usage?: ClaudeCount;
  readonly background?: true;
}

export type ClaudeCount = readonly [input: number, cached: number, output: number];

export type ClaudeStep =
  | { readonly say: string; readonly unstreamed?: true }
  | { readonly think: string }
  | { readonly usage: ClaudeCount }
  | ClaudeTool
  | { readonly together: readonly ClaudeTool[] }
  | { readonly lent: string; readonly args: Readonly<Record<string, unknown>> }
  | { readonly questions: readonly Readonly<Record<string, unknown>>[] }
  | { readonly plan: string }
  | { readonly helper: ClaudeHelper }
  | { readonly helperReturns: string }
  | { readonly elicit: string; readonly fields?: Readonly<Record<string, unknown>> }
  | { readonly request: string }
  | { readonly limits: Readonly<Record<string, unknown>> }
  | { readonly grandchild: true }
  | { readonly exit: number; readonly stderr?: string }
  | { readonly until: "steered" | "stopped" }
  | { readonly fail: string; readonly marked?: string };
