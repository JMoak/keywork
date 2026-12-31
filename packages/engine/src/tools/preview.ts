import { stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { readUtf8 } from "../text-edit.ts";
import type { ToolPreview } from "../tools.ts";
import type { ToolScope } from "./confine.ts";

export const previewCapBytes = 256 * 1024;

export type Edited = (before: string | null) => string | undefined;

export async function filePreview(
  scope: ToolScope,
  target: string,
  edited: Edited,
): Promise<ToolPreview | undefined> {
  const size = await sizeOf(target);
  if (size !== undefined && size > previewCapBytes) return undefined;
  const before = size === undefined ? null : await readUtf8(target);
  if (before === undefined) return undefined;
  return previewOf(shownPath(scope, target), before, edited(before));
}

export function previewOf(
  path: string,
  before: string | null,
  after: string | undefined,
): ToolPreview | undefined {
  if (after === undefined || !previewable(before) || !previewable(after)) return undefined;
  return { path, before, after };
}

async function sizeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
}

function previewable(side: string | null): boolean {
  return side === null || (!side.includes("\0") && Buffer.byteLength(side) <= previewCapBytes);
}

export function shownPath(scope: ToolScope, target: string): string {
  const inside = relative(scope.cwd, target);
  const outside = inside === "" || inside.startsWith("..") || isAbsolute(inside);
  return outside ? target : inside.split(sep).join("/");
}
