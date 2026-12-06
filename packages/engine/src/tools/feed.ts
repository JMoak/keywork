import type { FeedSaid } from "../feed/types.ts";
import type { SetOut } from "../show/store.ts";

export function saidWords(said: FeedSaid | undefined, text: string): string {
  if (said === undefined) return noItemWords;
  if (said.taken) return `His feed reads your line for this work: ${JSON.stringify(text)}.`;
  return `Your line replaced the one you gave ${secondsWords(said.secondsAgo)} ago, without a sound: he reads his feed at a glance, so one line on a piece of work is taken every thirty seconds, and a sooner one only replaces it.`;
}

export function readyWords(done: readonly SetOut[]): string {
  const ready = done.filter(({ setting }) => setting.state === "ready");
  const changed = done.filter(({ setting }) => setting.state !== "ready");
  const titles = ready.map(({ setting }) => `${calledOf(setting.what)} (${setting.id})`);
  return [
    ready.length === 0
      ? ""
      : `Ready on his feed; he has not opened it: ${titles.join("; ")}. He is at other work, so nothing rose on his screen; one press on the feed sets these out where you placed them.`,
    changed.length === 0
      ? ""
      : `Changed in place, where he already has it out: ${changed
          .map(({ setting }) => `${calledOf(setting.what)} (${setting.id})`)
          .join("; ")}.`,
  ]
    .filter((words) => words !== "")
    .join(" ");
}

export const noLineWords =
  "Not set out: give what to set out, say for one short line on his feed, or both.";

const noItemWords =
  "Your line did not reach his feed: no piece of work of yours stands there for this conversation yet.";

function secondsWords(seconds: number): string {
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

function calledOf(what: SetOut["setting"]["what"]): string {
  return JSON.stringify(what.title ?? what.ref.slice(0, 60));
}
