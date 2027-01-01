import { type Fields, fieldsOf, listIn, textIn } from "./fields.ts";
import type { OutsideMode } from "./types.ts";

export type AskCodex = (method: string, params: Fields | null) => Promise<unknown>;

/** The keeper's own settings first, then the presets Codex offers that nothing here forbids. */
export async function modesOf(ask: AskCodex): Promise<OutsideMode[]> {
  const [settings, required] = await Promise.all([settingsRead(ask), requirementsRead(ask)]);
  const own: OutsideMode = {
    id: ownSettings,
    label: "Your own settings",
    note: noteOn(settings),
    starting: true,
  };
  const allowed = presets.filter((preset) => isAllowed(preset, required));
  return [own, ...allowed.map(({ id, label, note }) => ({ id, label, note }))];
}

/** What a conversation is opened with. Nothing at all unless the keeper chose a preset. */
export function openedIn(mode: string | undefined): Fields {
  const preset = presetNamed(mode);
  return preset === undefined
    ? {}
    : { approvalPolicy: preset.approvalPolicy, sandbox: preset.sandbox };
}

/**
 * What one conversation follows. Codex keeps what a turn was given for every turn after it, so a
 * change is sent once, and going back to the keeper's own settings has to name them.
 */
export class FollowedMode {
  private current: string | undefined;
  private own: Fields | undefined;

  constructor(
    private readonly ask: AskCodex,
    private readonly cwd: string,
  ) {}

  opened(mode: string | undefined, answer: unknown): void {
    this.current = modeHad(mode) ?? ownSettings;
    if (this.current === ownSettings) this.own = reportedIn(answer);
  }

  resumed(mode: string | undefined): void {
    const had = modeHad(mode);
    this.current = had === ownSettings ? undefined : had;
  }

  async changeTo(mode: string | undefined): Promise<Fields> {
    const had = modeHad(mode);
    if (had === undefined || had === this.current) return {};
    const preset = presetNamed(had);
    if (preset !== undefined) {
      const sandboxPolicy = await this.policyFor(preset.sandbox);
      return { approvalPolicy: preset.approvalPolicy, sandboxPolicy };
    }
    this.own ??= await this.ownPermissions();
    return this.own;
  }

  follows(mode: string | undefined): void {
    this.current = modeHad(mode) ?? this.current;
  }

  private async policyFor(sandbox: SandboxMode): Promise<Fields> {
    if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
    if (sandbox === "read-only") return { type: "readOnly", networkAccess: false };
    const settings = await settingsRead(this.ask, this.cwd);
    const chosen = fieldsOf(settings.sandbox_workspace_write);
    return {
      type: "workspaceWrite",
      writableRoots: listIn(chosen, "writable_roots"),
      networkAccess: chosen.network_access === true,
      excludeTmpdirEnvVar: chosen.exclude_tmpdir_env_var === true,
      excludeSlashTmp: chosen.exclude_slash_tmp === true,
    };
  }

  private async ownPermissions(): Promise<Fields> {
    const answer = await this.ask("thread/start", { cwd: this.cwd, ephemeral: true });
    const threadId = textIn(fieldsOf(fieldsOf(answer).thread), "id");
    this.ask("thread/unsubscribe", { threadId }).catch(() => undefined);
    return reportedIn(answer);
  }
}

export const ownSettings = "own";

/** The mode as Codex has it. Nothing for a name it does not have, which changes nothing. */
export function modeHad(mode: string | undefined): string | undefined {
  return mode === ownSettings || presetNamed(mode) !== undefined ? mode : undefined;
}

type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

interface Preset {
  readonly id: string;
  readonly label: string;
  readonly note: string;
  readonly approvalPolicy: "on-request" | "never";
  readonly sandbox: SandboxMode;
}

const presets: readonly Preset[] = [
  {
    id: "read-only",
    label: "Read only",
    note: "Codex can read files in the folder. It asks before it edits files or reaches the internet.",
    approvalPolicy: "on-request",
    sandbox: "read-only",
  },
  {
    id: "auto",
    label: "Auto",
    note: "Codex can read and edit files in the folder and run commands. It asks before it reaches the internet or edits other files.",
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
  },
  {
    id: "full-access",
    label: "Full access",
    note: "Codex can edit files anywhere, run any command and reach the internet without asking.",
    approvalPolicy: "never",
    sandbox: "danger-full-access",
  },
];

function presetNamed(mode: string | undefined): Preset | undefined {
  return presets.find(({ id }) => id === mode);
}

function isAllowed({ approvalPolicy, sandbox }: Preset, required: Fields): boolean {
  const { allowedApprovalPolicies: policies, allowedSandboxModes: sandboxes } = required;
  const permits = (allowed: unknown, wanted: string) =>
    !Array.isArray(allowed) || allowed.includes(wanted);
  return permits(policies, approvalPolicy) && permits(sandboxes, sandbox);
}

async function settingsRead(ask: AskCodex, cwd?: string): Promise<Fields> {
  const answer = await ask("config/read", cwd === undefined ? {} : { cwd }).catch(() => undefined);
  return fieldsOf(fieldsOf(answer).config);
}

async function requirementsRead(ask: AskCodex): Promise<Fields> {
  const answer = await ask("configRequirements/read", null).catch(() => undefined);
  return fieldsOf(fieldsOf(answer).requirements);
}

function reportedIn(answer: unknown): Fields {
  const { approvalPolicy, sandbox } = fieldsOf(answer);
  return { approvalPolicy, sandboxPolicy: sandbox };
}

function noteOn(settings: Fields): string {
  const { approval_policy: policy } = settings;
  const approvals = typeof policy === "object" && policy !== null ? "granular" : policy;
  const reviewer = textIn(settings, "approvals_reviewer");
  const named = [
    ...(typeof approvals === "string" ? [`approvals ${approvals}`] : []),
    ...(reviewer === undefined ? [] : [`reviewed by ${reviewer}`]),
    ...(["sandbox_mode", "default_permissions"] as const).flatMap((field) => {
      const value = textIn(settings, field);
      return value === undefined ? [] : [`${settingNames[field]} ${value}`];
    }),
  ];
  return named.length === 0
    ? "What Codex does by itself: your settings name no approvals and no sandbox."
    : `As your Codex settings say: ${named.join(", ")}.`;
}

const settingNames = { sandbox_mode: "sandbox", default_permissions: "permissions" } as const;
