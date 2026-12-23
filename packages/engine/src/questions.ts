import { oneLineOf } from "./feed/store.ts";
import type { Question, QuestionAnswers } from "./outside/types.ts";

export const longestAnswerChars = 4_000;

export interface QuestionRefusal {
  question: string;
  error: string;
}

export function answersRefusal(
  questions: readonly Question[],
  answers: QuestionAnswers = {},
): QuestionRefusal | undefined {
  const asked = new Set(questions.map(({ id }) => id));
  const unasked = Object.keys(answers).find((id) => !asked.has(id));
  if (unasked !== undefined) {
    return { question: unasked, error: `this request asks no question called ${unasked}` };
  }
  for (const question of questions) {
    const error = answerProblem(question, answersTo(question, answers));
    if (error !== undefined) return { question: question.id, error };
  }
  return undefined;
}

export function answersTo(
  { id }: Pick<Question, "id">,
  answers: QuestionAnswers = {},
): readonly string[] {
  return Object.hasOwn(answers, id) ? (answers[id] ?? []) : [];
}

export function questionLineOf(questions: readonly Question[]): string | undefined {
  const [first] = questions;
  if (first === undefined) return undefined;
  const words = oneLineOf(first.text);
  const others = questions.length - 1;
  if (others === 0) return words;
  return `${words} (and ${others} more ${others === 1 ? "question" : "questions"})`;
}

export function answeredWords(questions: readonly Question[], answers: QuestionAnswers): string {
  return questions
    .map((question) => {
      const given = answersTo(question, answers).map((answer) => JSON.stringify(answer));
      return `To ${JSON.stringify(question.text)} they answered ${given.join(" and ")}.`;
    })
    .join(" ");
}

function answerProblem(question: Question, given: readonly string[]): string | undefined {
  if (given.length === 0) return `"${question.text}" has no answer yet`;
  if (given.some((answer) => answer.trim() === ""))
    return `an answer to "${question.text}" is empty`;
  if (new Set(given).size !== given.length) return `"${question.text}" has the same answer twice`;
  if (question.many !== true && given.length > 1) return `"${question.text}" takes one answer`;
  const written = given.filter((answer) => !isChoice(question, answer));
  if (written.some((answer) => answer.length > longestAnswerChars)) {
    return `an answer to "${question.text}" is longer than ${longestAnswerChars} characters`;
  }
  const [other, ...more] = written;
  if (other === undefined) return undefined;
  if (!takesText(question)) {
    return `"${oneLineOf(other, 60)}" is not one of the choices for "${question.text}": ${choicesOf(question)}`;
  }
  return more.length > 0 ? `"${question.text}" takes one answer in your own words` : undefined;
}

function isChoice({ choices }: Question, answer: string): boolean {
  return choices.some(({ label }) => label === answer);
}

function takesText({ choices, free }: Question): boolean {
  return free === true || choices.length === 0;
}

function choicesOf({ choices }: Question): string {
  return choices.map(({ label }) => label).join(", ");
}
