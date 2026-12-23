import { describe, expect, it } from "vitest";
import type { ElicitationField, FormElicitation } from "./elicitation.ts";
import { answeredFormContent, formQuestions } from "./elicitation-questions.ts";

const handle: ElicitationField = { name: "handle", kind: "string", required: true };
const size: ElicitationField = {
  name: "size",
  kind: "enum",
  required: false,
  title: "Size",
  options: ["small", "large"],
};
const days: ElicitationField = {
  name: "days",
  kind: "set",
  required: true,
  options: ["sat", "sun"],
};
const loud: ElicitationField = { name: "loud", kind: "boolean", required: true, default: false };
const port: ElicitationField = { name: "port", kind: "integer", required: true };

function form(...fields: ElicitationField[]): FormElicitation {
  return { mode: "form", server: "garden", key: "k", message: "Set it up", fields };
}

describe("the questions of a form", () => {
  it("asks each choice and text of a form the defaults cannot answer", () => {
    expect(formQuestions(form(handle, size, days, loud))).toEqual([
      { id: "handle", text: "Set it up (handle)", header: "handle", choices: [], free: true },
      {
        id: "size",
        text: "Set it up (Size)",
        header: "Size",
        choices: [{ label: "small" }, { label: "large" }, { label: "Leave it out" }],
      },
      {
        id: "days",
        text: "Set it up (days)",
        header: "days",
        choices: [{ label: "sat" }, { label: "sun" }],
        many: true,
      },
      {
        id: "loud",
        text: "Set it up (loud)",
        header: "loud",
        choices: [{ label: "Yes" }, { label: "No", detail: "The default" }],
      },
    ]);
  });

  it("asks nothing when the defaults already answer, or when a number is needed", () => {
    expect(formQuestions(form(size, loud))).toBeUndefined();
    expect(formQuestions(form(handle, port))).toBeUndefined();
    expect(formQuestions(form(handle, { ...port, default: 80 }))).toHaveLength(1);
  });

  it("turns the answers into the values the form asked for", () => {
    const fields = [handle, size, days, loud, { ...port, default: 80 }];
    const answers = {
      handle: ["osk"],
      size: ["Leave it out"],
      days: ["sat", "sun"],
      loud: ["Yes"],
    };

    expect(answeredFormContent(fields, answers)).toEqual({
      handle: "osk",
      days: ["sat", "sun"],
      loud: true,
      port: 80,
    });
  });
});
