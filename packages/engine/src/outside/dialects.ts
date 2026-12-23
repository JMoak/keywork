import { claudeDialect } from "./claude.ts";
import { codexDialect } from "./codex.ts";
import type { OutsideDialect } from "./dialect.ts";

export const outsideDialects: readonly OutsideDialect[] = [codexDialect, claudeDialect];
