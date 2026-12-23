import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface BranchBookOptions {
  changed(): void;
  staleMs?: number | undefined;
  now?: (() => number) | undefined;
  read?: ((directory: string) => Promise<string | undefined>) | undefined;
}

export interface BranchBook {
  branchOf(directory: string): string | undefined;
}

export const branchStaleMs = 3_000;

export function branchBook(options: BranchBookOptions): BranchBook {
  const { staleMs = branchStaleMs, now = Date.now, read = checkedOutBranch } = options;
  const known = new Map<string, { branch: string | undefined; at: number }>();
  const reading = new Set<string>();
  const look = async (directory: string) => {
    reading.add(directory);
    const branch = await read(directory).catch(() => undefined);
    reading.delete(directory);
    const before = known.get(directory)?.branch;
    known.set(directory, { branch, at: now() });
    if (branch !== before) options.changed();
  };
  return {
    branchOf: (directory) => {
      const found = known.get(directory);
      const stale = found === undefined || now() - found.at >= staleMs;
      if (stale && !reading.has(directory)) void look(directory);
      return found?.branch;
    },
  };
}

export async function checkedOutBranch(directory: string): Promise<string | undefined> {
  for (let at = resolve(directory); ; at = dirname(at)) {
    const head = await headIn(at);
    if (head !== undefined) return head.match(/^ref: refs\/heads\/(.+)$/)?.[1];
    if (dirname(at) === at) return undefined;
  }
}

async function headIn(directory: string): Promise<string | undefined> {
  const dotGit = join(directory, ".git");
  const own = await firstLineIn(join(dotGit, "HEAD"));
  if (own !== undefined) return own;
  const pointed = (await firstLineIn(dotGit))?.match(/^gitdir: *(.+)$/)?.[1];
  return pointed === undefined ? undefined : firstLineIn(join(resolve(directory, pointed), "HEAD"));
}

async function firstLineIn(file: string): Promise<string | undefined> {
  const text = await readFile(file, "utf8").catch(() => undefined);
  return text?.split(/\r?\n/, 1)[0]?.trim();
}
