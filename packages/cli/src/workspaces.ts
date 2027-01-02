import { existsSync, readdirSync, rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import {
  listWorkspaces,
  namedWorkspaceDir,
  openWorkspace,
  pathKeyedStringStore,
  resolveAnchor,
  slugProblem,
  type WorkspaceSlot,
  writeNamedWorkspaceDeclaration,
} from "@keywork/shared";
import type { WorkspaceChoice, WorkspacesPort } from "@keywork/tui";
import { type CommandIo, type Confirm, resolveCommandIo } from "./command-io.ts";
import { exitCodes } from "./dispatch.ts";
import { linkFocusDir, unlinkFocusDir } from "./link.ts";
import { defaultSessionDir, keyworkHome } from "./paths.ts";
import { scanSessions } from "./sessions/store.ts";

export interface WorkspaceRecall {
  recall(cwd: string): string | undefined;
  remember(cwd: string, slug: string | undefined): void;
}

export function workspaceRecallFile(home: string = keyworkHome()): string {
  return join(home, "workspace-mru.json");
}

const defaultWorkspaceEntry = "";

export function fileWorkspaceRecall(file: string = workspaceRecallFile()): WorkspaceRecall {
  const recalled = pathKeyedStringStore(file);
  return {
    recall: (cwd) => emptyToUndefined(recalled.get(cwd)),
    remember: (cwd, slug) => recalled.set(cwd, slug ?? defaultWorkspaceEntry),
  };
}

export function selectWorkspace(
  cwd: string,
  requested: string | undefined,
  recall: WorkspaceRecall,
  warn: (line: string) => void,
): string | undefined {
  if (requested === defaultWorkspaceWord) return undefined;
  const slug = requested ?? recall.recall(cwd);
  if (slug === undefined || openWorkspace(cwd, slug) !== undefined) return slug;
  warn(
    requested === undefined
      ? `keywork: the last-used workspace "${slug}" is gone, opening the default`
      : `keywork: no workspace named "${slug}" here, opening the default · keywork workspace list`,
  );
  return undefined;
}

export function unknownWorkspaceProblem(
  cwd: string,
  requested: string | undefined,
): string | undefined {
  if (requested === undefined || requested === defaultWorkspaceWord) return undefined;
  if (openWorkspace(cwd, requested) !== undefined) return undefined;
  return `no workspace named "${requested}" here · keywork workspace list shows what exists`;
}

export const defaultWorkspaceWord = "default";

export async function workspaceCommand(
  args: readonly string[],
  cwd: string,
  io: CommandIo = {},
  confirm?: Confirm,
  recall: WorkspaceRecall = fileWorkspaceRecall(),
): Promise<number> {
  const { print, printError } = resolveCommandIo(io);
  const root = resolveAnchor(cwd).root;
  const [subcommand = "list", slug] = args;
  switch (subcommand) {
    case "list":
      return printWorkspaces(root, recall.recall(cwd), print);
    case "new":
      return createWorkspace(root, slug, print, printError);
    case "use":
      return useWorkspace(cwd, slug, recall, print, printError);
    case "rm":
    case "prune":
      return removeWorkspace(cwd, root, slug, recall, print, printError, confirm);
    default:
      printError(
        `keywork workspace: unknown subcommand "${subcommand}" (expected list, new, use, or rm)`,
      );
      return exitCodes.usage;
  }
}

export interface WorkspacesPortOptions {
  cwd: string;
  current: string | undefined;
  recall: WorkspaceRecall;
  requestSwitch(slug: string | undefined): void;
  sessionDirFor?(slug: string | undefined): string;
}

export function workspacesPort(options: WorkspacesPortOptions): WorkspacesPort {
  const root = resolveAnchor(options.cwd).root;
  const sessionDirFor = options.sessionDirFor ?? ((slug) => defaultSessionDir(options.cwd, slug));
  return {
    list: () =>
      Promise.all(
        listWorkspaces(root).map(async (slot) => ({
          ...choiceOf(slot, options.current),
          focusDirs: focusDirsOf(options.cwd, slot),
          ...(await sessionFacts(sessionDirFor(slot.slug))),
        })),
      ),
    linkFocusDir: async (slug, dir) => linkFocusDir(options.cwd, slug, dir),
    unlinkFocusDir: async (slug, dir) => unlinkFocusDir(options.cwd, slug, dir),
    create: async (slug) => {
      if (openWorkspace(options.cwd, slug) !== undefined) {
        throw new Error(`a workspace named ${slug} already exists · /workspace ${slug} opens it`);
      }
      writeNamedWorkspaceDeclaration(root, slug, { name: nameFromSlug(slug) });
    },
    use: async (slug) => {
      if (slug !== undefined && openWorkspace(options.cwd, slug) === undefined) {
        throw new Error(`no workspace named ${slug} · /workspace new ${slug} creates it`);
      }
      options.recall.remember(options.cwd, slug);
      options.requestSwitch(slug);
    },
  };
}

export function nameFromSlug(slug: string): string {
  return slug.split("-").filter(Boolean).join(" ");
}

type SessionFacts = Pick<WorkspaceChoice, "sessions" | "lastUsed">;

function choiceOf(
  slot: WorkspaceSlot,
  current: string | undefined,
): Omit<WorkspaceChoice, "focusDirs" | keyof SessionFacts> {
  return {
    slug: slot.slug,
    name: slot.problem === undefined ? (slot.name ?? "default") : "(unavailable)",
    declared: slot.declared,
    current: slot.slug === current,
    notes: noteCount(slot.vaultPath),
  };
}

function focusDirsOf(cwd: string, slot: WorkspaceSlot): readonly string[] {
  if (!slot.declared || slot.problem !== undefined) return [];
  return openWorkspace(cwd, slot.slug)?.focusDirs ?? [];
}

async function sessionFacts(dir: string): Promise<SessionFacts> {
  const { stores } = await scanSessions(dir);
  const used = stores.filter((store) => store.stats().entries > 0);
  const touched = await Promise.all(used.map((store) => stat(store.file).then((s) => s.mtimeMs)));
  return {
    sessions: used.length,
    lastUsed: touched.length === 0 ? undefined : Math.max(...touched),
  };
}

function printWorkspaces(
  root: string,
  recalled: string | undefined,
  print: (line: string) => void,
): number {
  for (const slot of listWorkspaces(root)) {
    const mark = slot.slug === recalled ? "*" : " ";
    const label = (slot.slug ?? "default").padEnd(20);
    print(`${mark} ${label} ${slotName(slot).padEnd(24)} ${relative(root, slot.vaultPath)}`);
  }
  print(`root ${root} · * opens next`);
  return 0;
}

function slotName(slot: WorkspaceSlot): string {
  if (slot.problem !== undefined) return `(unavailable · ${slot.problem})`;
  return slot.declared ? (slot.name ?? "") : "(not set up yet)";
}

function createWorkspace(
  root: string,
  slug: string | undefined,
  print: (line: string) => void,
  printError: (line: string) => void,
): number {
  if (slug === undefined) {
    printError("usage: keywork workspace new <slug>");
    return 1;
  }
  const problem = slugProblem(slug);
  if (problem !== undefined) {
    printError(`"${slug}" isn't a workspace slug · ${problem}`);
    return 1;
  }
  if (existsSync(namedWorkspaceDir(root, slug))) {
    printError(`a workspace named ${slug} already exists here`);
    return 1;
  }
  const file = writeNamedWorkspaceDeclaration(root, slug, { name: nameFromSlug(slug) });
  print(`workspace ${slug} ready at ${dirname(file)}`);
  print(`open it with: keywork workspace use ${slug}`);
  return 0;
}

function useWorkspace(
  cwd: string,
  slug: string | undefined,
  recall: WorkspaceRecall,
  print: (line: string) => void,
  printError: (line: string) => void,
): number {
  if (slug === undefined) {
    printError("usage: keywork workspace use <slug|default>");
    return 1;
  }
  const chosen = slug === "default" ? undefined : slug;
  if (chosen !== undefined && openWorkspace(cwd, chosen) === undefined) {
    printError(`no workspace named ${chosen} here · keywork workspace new ${chosen} creates it`);
    return 1;
  }
  recall.remember(cwd, chosen);
  print(`the next keywork launch from here opens ${chosen ?? "the default workspace"}`);
  return 0;
}

async function removeWorkspace(
  cwd: string,
  root: string,
  slug: string | undefined,
  recall: WorkspaceRecall,
  print: (line: string) => void,
  printError: (line: string) => void,
  confirm: Confirm | undefined,
): Promise<number> {
  if (slug === undefined || slug === "default") {
    printError("usage: keywork workspace rm <slug> · the default workspace is never removed");
    return 1;
  }
  const dir = namedWorkspaceDir(root, slug);
  if (!existsSync(dir)) {
    printError(`no workspace named ${slug} here`);
    return 1;
  }
  const notes = noteCount(join(dir, "memory"));
  if (notes > 0) {
    if (confirm === undefined) {
      printError(
        `workspace ${slug} holds ${notes} memory ${notes === 1 ? "file" : "files"} · run this from a terminal to confirm the removal`,
      );
      return 1;
    }
    if (!(await confirm(`remove workspace ${slug} and its ${notes} memory files? [y/N] `))) {
      print("okay, kept");
      return 1;
    }
  }
  rmSync(dir, { recursive: true, force: true });
  if (recall.recall(cwd) === slug) recall.remember(cwd, undefined);
  print(`removed workspace ${slug}`);
  return 0;
}

function noteCount(dir: string): number {
  try {
    return readdirSync(dir, { withFileTypes: true }).reduce((count, entry) => {
      if (entry.isDirectory()) return count + noteCount(join(dir, entry.name));
      return entry.name.endsWith(".md") ? count + 1 : count;
    }, 0);
  } catch {
    return 0;
  }
}

function emptyToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value === defaultWorkspaceEntry ? undefined : value;
}
