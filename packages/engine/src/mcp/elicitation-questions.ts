import type { Question, QuestionAnswers, QuestionChoice } from "../outside/types.ts";
import { answersTo } from "../questions.ts";
import {
  defaultFormContent,
  type ElicitationField,
  type FormElicitation,
  validateFormContent,
} from "./elicitation.ts";

export function formQuestions({ message, fields }: FormElicitation): Question[] | undefined {
  if (satisfiedByDefaults(fields)) return undefined;
  if (!satisfiedByDefaults(fields.filter((field) => !isPlain(field)))) return undefined;
  const plain = fields.filter(isPlain);
  return plain.map((field) => ({
    id: field.name,
    text: questionText(message, field, plain.length),
    header: field.title ?? field.name,
    choices: choicesFor(field),
    ...(field.kind === "set" && { many: true }),
    ...(field.kind === "string" && { free: true }),
  }));
}

export function answeredFormContent(
  fields: readonly ElicitationField[],
  answers: QuestionAnswers | undefined,
): Record<string, unknown> {
  const content = defaultFormContent(fields);
  for (const field of fields.filter(isPlain)) {
    const given = answersTo({ id: field.name }, answers);
    if (given.length === 0) continue;
    if (isLeftOut(field, given)) delete content[field.name];
    else content[field.name] = valueFor(field, given);
  }
  return content;
}

const leaveOut = "Leave it out";
const yes = "Yes";
const no = "No";

function satisfiedByDefaults(fields: readonly ElicitationField[]): boolean {
  return validateFormContent(fields, defaultFormContent(fields)).length === 0;
}

function isPlain({ kind }: ElicitationField): boolean {
  return kind !== "number" && kind !== "integer";
}

function questionText(message: string, field: ElicitationField, asked: number): string {
  const label = field.description ?? field.title ?? field.name;
  if (message === "") return label;
  return asked === 1 ? message : `${message} (${label})`;
}

function choicesFor(field: ElicitationField): QuestionChoice[] {
  const skipping = field.required || field.default !== undefined ? [] : [{ label: leaveOut }];
  return [...labelsFor(field).map((label) => choiceOf(field, label)), ...skipping];
}

function labelsFor({ kind, options, default: standing }: ElicitationField): readonly string[] {
  if (kind === "boolean") return [yes, no];
  if (kind !== "string") return options ?? [];
  return typeof standing === "string" && standing.trim() !== "" ? [standing] : [];
}

function choiceOf(field: ElicitationField, label: string): QuestionChoice {
  return isDefault(field, label) ? { label, detail: "The default" } : { label };
}

function isDefault({ kind, default: standing }: ElicitationField, label: string): boolean {
  if (kind === "boolean") return standing === (label === yes);
  return Array.isArray(standing) ? standing.includes(label) : standing === label;
}

function isLeftOut(field: ElicitationField, given: readonly string[]): boolean {
  return !field.required && given.includes(leaveOut) && !labelsFor(field).includes(leaveOut);
}

function valueFor({ kind }: ElicitationField, given: readonly string[]): unknown {
  if (kind === "set") return [...given];
  return kind === "boolean" ? given[0] === yes : given[0];
}
