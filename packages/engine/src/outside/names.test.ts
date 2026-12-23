import { expect, it } from "vitest";
import { outsideDialects } from "./dialects.ts";
import { outsideAgentLabel } from "./names.ts";

it("knows every agent program the engine can start, and nothing else", () => {
  for (const { id, label } of outsideDialects) expect(outsideAgentLabel(id)).toBe(label);
  expect(outsideAgentLabel("openrouter")).toBeUndefined();
  expect(outsideAgentLabel("toString")).toBeUndefined();
});
