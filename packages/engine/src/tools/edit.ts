import { writeFile } from "node:fs/promises";
import { z } from "zod";
import { applyLiteralEdit, readUtf8 } from "../text-edit.ts";
import { annotatedResult } from "./after-save.ts";
import type { ToolScope } from "./confine.ts";
import { defineTool } from "./define.ts";
import { filePreview } from "./preview.ts";
import { type FileToolOptions, proposeVaultNote, writeTarget } from "./protected-writes.ts";

const schema = z.object({
  path: z.string().describe("File path, absolute or relative to the working directory."),
  oldText: z.string().min(1).describe("Exact text to replace, including whitespace."),
  newText: z.string().describe("Replacement text."),
  replaceAll: z.boolean().optional().describe("Replace every occurrence instead of exactly one."),
});

type EditRequest = z.infer<typeof schema>;

export function editTool(scope: ToolScope, options: FileToolOptions = {}) {
  return defineTool({
    name: "edit",
    description: "Replace exact text in a file. oldText must match exactly once unless replaceAll.",
    schema,
    mutates: true,
    run: async (request, signal) => {
      const target = writeTarget(scope, request.path, options.vault);
      const raw = await readUtf8(target.path);
      if (raw === undefined)
        throw new Error(`Cannot edit ${request.path} as UTF-8 without data loss`);
      const { content, occurrences } = replaced(raw, request);
      if (target.kind === "vault-note")
        return proposeVaultNote(target, content, request.path, options.origin, options.session);
      await writeFile(target.path, content, "utf8");
      const label = occurrences === 1 ? "1 occurrence" : `${occurrences} occurrences`;
      return annotatedResult(
        `Replaced ${label} in ${request.path}`,
        options.afterSave,
        target.path,
        signal,
      );
    },
    preview: async (request) => {
      const target = writeTarget(scope, request.path, options.vault);
      if (target.kind === "vault-note") return undefined;
      return filePreview(scope, target.path, (before) =>
        before === null ? undefined : replaced(before, request).content,
      );
    },
  });
}

function replaced(raw: string, { path, oldText, newText, replaceAll }: EditRequest) {
  const result = applyLiteralEdit(raw, oldText, newText, replaceAll);
  if ("error" in result) throw new Error(`${path}: ${result.error}`);
  return result;
}
