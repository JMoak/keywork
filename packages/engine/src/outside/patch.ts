import { toUnixEol } from "@keywork/shared";

export interface Hunk {
  readonly start: number;
  readonly before: readonly string[];
  readonly after: readonly string[];
}

export function hunksOf(diff: string): Hunk[] {
  const lines = toUnixEol(diff).split("\n");
  const hunks: Hunk[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const header = hunkHeader.exec(lines[index] ?? "");
    if (header === null) continue;
    const hunk = hunkUnder(header, lines, index + 1);
    hunks.push(hunk);
    index += hunk.length;
  }
  return hunks;
}

export function patched(content: string, hunks: readonly Hunk[]): string | undefined {
  const lines = toUnixEol(content).split("\n");
  let shift = 0;
  for (const { start, before, after } of hunks) {
    const at = (before.length === 0 ? start : start - 1) + shift;
    if (before.some((line, offset) => lines[at + offset] !== line)) return undefined;
    lines.splice(at, before.length, ...after);
    shift += after.length - before.length;
  }
  const text = lines.join("\n");
  return content.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text;
}

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

function hunkUnder(
  [, start, oldCount = "1", newCount = "1"]: RegExpExecArray,
  lines: readonly string[],
  from: number,
): Hunk & { length: number } {
  const before: string[] = [];
  const after: string[] = [];
  let index = from;
  while (before.length < Number(oldCount) || after.length < Number(newCount)) {
    const line = lines[index];
    if (line === undefined) break;
    const text = line.slice(1);
    if (line[0] !== "+" && line[0] !== "\\") before.push(text);
    if (line[0] !== "-" && line[0] !== "\\") after.push(text);
    index += 1;
  }
  return { start: Number(start), before, after, length: index - from };
}
