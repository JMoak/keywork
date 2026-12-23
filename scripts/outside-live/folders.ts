import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

export interface LiveFolders {
  readonly folder: string;
  readonly state: string;
}

export function refusalOf(given: LiveFolders, home: string = homedir()): string | undefined {
  const folder = realPathOf(resolve(given.folder));
  const state = realPathOf(resolve(given.state));
  if (keepsOwnState(folder, home)) return `the folder to work in ${isYourOwn}`;
  if (keepsOwnState(state, home)) return `the state folder ${isYourOwn}`;
  if (within(state, folder) || within(folder, state)) {
    return "the state folder and the folder to work in must be apart";
  }
  if (existsSync(state) && readdirSync(state).length > 0) {
    return "the state folder is not empty; pass a new one";
  }
  return undefined;
}

const isYourOwn = "is your home folder or inside a .keywork folder; pass a new one somewhere else";

function keepsOwnState(path: string, home: string): boolean {
  return (
    folded(path) === folded(realPathOf(home)) ||
    path.split(sep).some((name) => name.toLowerCase() === ".keywork") ||
    within(path, realPathOf(join(home, ".keywork")))
  );
}

function realPathOf(path: string): string {
  if (existsSync(path)) return realpathSync.native(path);
  const parent = dirname(path);
  return parent === path ? path : join(realPathOf(parent), basename(path));
}

function within(path: string, folder: string): boolean {
  return folded(path) === folded(folder) || folded(path).startsWith(folded(folder + sep));
}

function folded(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}
