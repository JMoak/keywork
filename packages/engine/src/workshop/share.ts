import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, relative, resolve, win32 } from "node:path";
import type { Workshop } from "./substrate.ts";

export type ShareRefusalCode = "share-home" | "share-root" | "share-state";

export interface ShareLimits {
  readonly home: string;
  readonly stateRoots: readonly string[];
}

export type WorkspaceShare =
  | {
      readonly kind: "shared";
      readonly host: string;
      readonly inside: string;
      readonly masked: readonly string[];
    }
  | { readonly kind: "refused"; readonly code: ShareRefusalCode; readonly words: string };

export const maskedInShare = [".git", ".keywork", ".stead"] as const;

export function defaultShareLimits(stateDir: string): ShareLimits {
  const home = homedir();
  return { home, stateRoots: [stateDir, join(home, ".keywork"), join(home, ".stead")] };
}

export function shareOf(
  workspace: string,
  limits: ShareLimits,
  exists: (path: string) => boolean = existsSync,
): WorkspaceShare {
  const host = resolve(workspace);
  if (parse(host).root === host) {
    return refused("share-root", `${host} is a whole drive, and a workshop is never given one`);
  }
  if (samePath(host, limits.home)) {
    return refused(
      "share-home",
      `${host} is the keeper's home folder, and a workshop is never given it`,
    );
  }
  if (limits.stateRoots.some((root) => within(host, root) || within(root, host))) {
    return refused(
      "share-state",
      `${host} holds or sits inside the engine's own state, which no workshop may reach`,
    );
  }
  return folderShare(host, exists);
}

export type SharedFolder = Extract<WorkspaceShare, { kind: "shared" }>;

export function shareArgs(share: SharedFolder): string[] {
  const host = forwardSlashed(share.host);
  return [host, ...share.masked.map((name) => `${host}/${name}:${share.inside}/${name}:ro`)];
}

export function sharesOf(
  workshop: Pick<Workshop, "substrate" | "shares" | "workspace" | "unshared" | "workdir">,
): readonly string[] {
  if (workshop.shares !== undefined) return workshop.shares;
  const { workspace } = workshop;
  const raisedShared =
    workshop.substrate === "sbx" &&
    workspace !== undefined &&
    workshop.unshared === undefined &&
    workshop.workdir === insidePathOf(resolve(workspace));
  return raisedShared ? [workspace] : [];
}

export function sharedAlready(shares: readonly string[], folder: string): boolean {
  return shares.some((shared) => within(shared, folder));
}

export function folderShare(
  folder: string,
  exists: (path: string) => boolean = existsSync,
): SharedFolder {
  const host = resolve(folder);
  return {
    kind: "shared",
    host,
    inside: insidePathOf(host),
    masked: maskedInShare.filter((name) => exists(join(host, name))),
  };
}

export function insidePathOf(host: string): string {
  const drive = /^([A-Za-z]):[\\/]/.exec(host);
  if (drive === null) return forwardSlashed(host);
  return `/${drive[1]?.toLowerCase()}/${forwardSlashed(host.slice(3))}`.replace(/\/+$/, "");
}

function refused(code: ShareRefusalCode, words: string): WorkspaceShare {
  return { kind: "refused", code, words };
}

function within(parent: string, child: string): boolean {
  const between = relativeOf(parent, child);
  return (
    between === "" ||
    (!between.startsWith("..") && !win32.isAbsolute(between) && !between.startsWith("/"))
  );
}

function samePath(left: string, right: string): boolean {
  return relativeOf(left, right) === "";
}

function relativeOf(from: string, to: string): string {
  const fold = process.platform === "win32" || /^[A-Za-z]:/.test(from);
  const [a, b] = fold ? [from.toLowerCase(), to.toLowerCase()] : [from, to];
  return relative(resolve(a), resolve(b));
}

function forwardSlashed(path: string): string {
  return path.replaceAll("\\", "/");
}
