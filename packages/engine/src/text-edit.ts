import { isUtf8 } from "node:buffer";
import { readFile } from "node:fs/promises";
import { countOccurrences, toUnixEol } from "@keywork/shared";

export async function readUtf8(path: string): Promise<string | undefined> {
  const bytes = await readFile(path);
  return isUtf8(bytes) ? bytes.toString("utf8") : undefined;
}

export function applyLiteralEdit(
  raw: string,
  oldText: string,
  newText: string,
  replaceAll = false,
): { content: string; occurrences: number } | { error: string } {
  const unpaired = /\p{Surrogate}/u;
  if (unpaired.test(oldText) || unpaired.test(newText))
    return { error: "oldText and newText must contain complete Unicode characters" };

  const content = toUnixEol(raw);
  const search = toUnixEol(oldText);
  const occurrences = countOccurrences(content, search);
  if (occurrences === 0)
    return { error: "oldText not found. Read the current text to match it exactly" };
  if (!replaceAll) {
    if (occurrences > 1)
      return { error: `oldText matches ${occurrences} places. Add surrounding context` };
    const first = content.indexOf(search);
    if (content.indexOf(search, first + 1) !== -1)
      return { error: "oldText overlaps another match. Add surrounding context" };
  }

  const replacement = toUnixEol(newText);
  const edited =
    content === raw
      ? content.replaceAll(search, () => replacement)
      : replaceAtOriginalOffsets(raw, content, search, replacement);
  return { content: edited, occurrences };
}

function replaceAtOriginalOffsets(
  raw: string,
  content: string,
  search: string,
  replacement: string,
): string {
  const originalOffset = originalOffsets(raw);
  const firstEnding = raw.match(/\r?\n/)?.[0] ?? "\n";
  let previous = 0;
  let result = "";
  for (
    let at = content.indexOf(search);
    at !== -1;
    at = content.indexOf(search, at + search.length)
  ) {
    const start = originalOffset(at);
    const end = originalOffset(at + search.length);
    const endings = raw.slice(start, end).match(/\r?\n/g) ?? [];
    let line = 0;
    result += raw.slice(previous, start);
    result += replacement.replaceAll("\n", () => endings[line++] ?? endings.at(-1) ?? firstEnding);
    previous = end;
  }
  return result + raw.slice(previous);
}

function originalOffsets(raw: string) {
  let removed = 0;
  let next = raw.indexOf("\r\n");
  return (offset: number) => {
    while (next !== -1 && next < offset + removed) {
      removed++;
      next = raw.indexOf("\r\n", next + 2);
    }
    return offset + removed;
  };
}
