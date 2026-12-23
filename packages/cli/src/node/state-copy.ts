import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rename, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import type { NodePaths } from "./paths.ts";

export interface StateCopy {
  readonly dir: string;
  readonly bytes: number;
}

export class NoRoomError extends Error {
  constructor(needed: number, free: number) {
    super(
      `a copy of the engine's state needs ${megabytes(needed)} MB and the disk has ${megabytes(free)} MB free; nothing was changed`,
    );
    this.name = "NoRoomError";
  }
}

/** Measured before anything stops, so that a full disk is found while the old engine still runs. */
export async function requireRoomForCopy(paths: NodePaths): Promise<void> {
  const sizes = await Promise.all((await stateEntries(paths)).map(sizeOf));
  const needed = sizes.reduce((sum, size) => sum + size, 0);
  const { bavail, bsize } = await statfs(paths.userState);
  const free = bavail * bsize;
  if (free < needed * 2 + spareBytes) throw new NoRoomError(needed, free);
}

/** The engine must be stopped: its databases are only whole on disk once it has let go of them. */
export async function copyState(paths: NodePaths, name: string): Promise<StateCopy> {
  const dir = await freshFolder(join(paths.backups, name));
  const entries = await stateEntries(paths);
  await mkdir(join(dir, copied));
  for (const entry of entries) {
    const to = join(dir, copied, relative(paths.userState, entry));
    await mkdir(dirname(to), { recursive: true });
    await cp(entry, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  }
  const bytes = await sizeOf(join(dir, copied));
  await writeFile(join(dir, whole), `${JSON.stringify({ bytes, entries: entries.length })}\n`);
  return { dir, bytes };
}

/** What is there now is moved beside the copy, never deleted. */
export async function putBack(paths: NodePaths, { dir }: StateCopy): Promise<void> {
  if (!existsSync(join(dir, whole))) throw new Error(`the copy at ${dir} is not whole`);
  const aside = await freshFolder(join(dir, "set-aside"));
  for (const entry of await stateEntries(paths)) {
    const to = join(aside, relative(paths.userState, entry));
    await mkdir(dirname(to), { recursive: true });
    await rename(entry, to);
  }
  await cp(join(dir, copied), paths.userState, { recursive: true, preserveTimestamps: true });
}

const copied = "state";
const whole = "whole.json";
const spareBytes = 200 * 1024 * 1024;

/**
 * Left out: the engines themselves, which never change once stored, earlier copies, the logs, and the
 * three databases this process holds open while it works, which it puts right on its own.
 */
async function stateEntries(paths: NodePaths): Promise<string[]> {
  const held = [paths.registry, paths.mutations, paths.ownership].map((file) => basename(file));
  const ours = await entriesOf(paths.userState, (name) => {
    const path = join(paths.userState, name);
    return path !== paths.runtime && path !== paths.backups && path !== paths.state;
  });
  const node = await entriesOf(
    paths.state,
    (name) =>
      join(paths.state, name) !== paths.logs && !held.some((database) => name.startsWith(database)),
  );
  return [...ours, ...node];
}

async function entriesOf(dir: string, wanted: (name: string) => boolean): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return (await readdir(dir)).filter(wanted).map((name) => join(dir, name));
}

async function freshFolder(wanted: string): Promise<string> {
  for (let count = 1; ; count += 1) {
    const dir = count === 1 ? wanted : `${wanted}-${count}`;
    if (existsSync(dir)) continue;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
}

async function sizeOf(path: string): Promise<number> {
  const about = await stat(path).catch(() => undefined);
  if (about === undefined) return 0;
  if (!about.isDirectory()) return about.size;
  const inside = await Promise.all((await readdir(path)).map((name) => sizeOf(join(path, name))));
  return inside.reduce((sum, size) => sum + size, 0);
}

function megabytes(bytes: number): number {
  return Math.ceil(bytes / (1024 * 1024));
}
