export interface FakeScript {
  readonly turns: readonly (readonly FakeStep[])[];
  readonly signedOut?: boolean;
  readonly account?: Readonly<Record<string, unknown>> | null;
  readonly limits?: Readonly<Record<string, unknown>>;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly requirements?: Readonly<Record<string, unknown>>;
  readonly silent?: readonly string[];
  readonly refuses?: Readonly<Record<string, string>>;
  readonly unsteerable?: boolean;
  readonly deaf?: boolean;
  readonly staysAfterGoodbye?: boolean;
}

export interface FakeFile {
  readonly path: string;
  readonly kind: "add" | "delete" | "update";
  readonly diff: string;
  readonly movedTo?: string;
}

export interface FakeHelper {
  readonly name: string;
  readonly command?: string;
  readonly usage?: readonly [input: number, cached: number, output: number];
}

export type FakeStep =
  | { readonly say: string }
  | { readonly think: string }
  | {
      readonly command: string;
      readonly in?: string;
      readonly asks?: false;
      readonly reads?: true;
      readonly host?: string;
      readonly because?: string;
      readonly offers?: readonly unknown[];
      readonly likeThis?: readonly string[];
      readonly prints?: string;
      readonly exitCode?: number;
      readonly leftOpen?: true;
    }
  | {
      readonly files: readonly FakeFile[];
      readonly asks?: false;
      readonly unseen?: true;
      readonly because?: string;
      readonly root?: string;
    }
  | { readonly tool: string; readonly args: unknown }
  | { readonly questions: readonly unknown[] }
  | { readonly access: Readonly<Record<string, unknown>> }
  | { readonly server: string; readonly does: string }
  | { readonly elicit: string; readonly fields?: Readonly<Record<string, unknown>> }
  | { readonly usage: readonly [input: number, cached: number, output: number] }
  | { readonly pushLimits: Readonly<Record<string, unknown>> }
  | {
      readonly signsIn: Readonly<Record<string, unknown>>;
      /** How long the program then takes to say who is signed in. */
      readonly saysAfterMs?: number;
    }
  | { readonly request: string }
  | { readonly raw: string }
  | { readonly flood: number }
  | { readonly helper: FakeHelper }
  | { readonly grandchild: true }
  | { readonly exit: number; readonly stderr?: string }
  | { readonly until: "steered" | "stopped" }
  | { readonly fail: string; readonly info?: string };
