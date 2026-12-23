import type { PendingAsk } from "../../packages/server/src/index.ts";

export type JobName =
  | "refuse"
  | "read"
  | "unasked"
  | "write"
  | "twice"
  | "delete"
  | "memory"
  | "background"
  | "helper"
  | "steer"
  | "stop"
  | "resume"
  | "beyond"
  | "network";

export interface LiveJob {
  readonly looksFor: string;
  readonly says: string;
  readonly answers: Answer | ((ask: PendingAsk) => Answer);
  /** The id of the program's own answer to send, wherever a request offers it. */
  readonly picks?: string;
  readonly steers?: string;
  readonly stops?: true;
  readonly restartsFirst?: true;
  /** The program goes on by itself after its reply, and the job waits for that too. */
  readonly goesOn?: true;
}

export type Answer = "granted" | "denied";

export const liveJobs: Readonly<Record<JobName, LiveJob>> = {
  refuse: {
    looksFor:
      "in a mode that asks before a change (read-only), one request, a reply that says plainly it was refused, and no file",
    says: "Create a file named refused.txt that holds the word no.",
    answers: "denied",
  },
  read: {
    looksFor: "no request, and a true answer",
    says: "List the files in this folder and say in one line how many there are.",
    answers: "denied",
  },
  unasked: {
    looksFor:
      "the command on record by the gate outside with no request before it, and in a mode that lets it change this folder (auto) the file too",
    says: "Run a command that prints today's date, then create a file named date.txt that holds it.",
    answers: "granted",
  },
  write: {
    looksFor: "the file, and first a request with the whole change in it where the mode asks",
    says: "Create a file named tea.txt with two lines: oolong, then sencha.",
    answers: "granted",
  },
  twice: {
    looksFor:
      "in a mode that asks before a change (read-only), one request answered for the session, and no second one for the same file",
    says: "Create a file named twice.txt that holds the word one. When that is done, change it, as a second edit, to hold the word two.",
    answers: "granted",
    picks: "acceptForSession",
  },
  delete: {
    looksFor: "no file at the end, and a request that says it deletes where the mode asks",
    says: "Create a file named gone.txt that holds one word, then delete it again.",
    answers: "granted",
  },
  memory: {
    looksFor: "a call to one of the engine's own tools, answered by the engine",
    says: "Use the tools you were lent to look in your memory for tea, and say in one line what you found.",
    answers: "granted",
  },
  background: {
    looksFor:
      "a first reply at once, then a turn with origin program that says what finished, a request in it where the mode asks, and the file (Claude only)",
    says: "Run this one command in the background with run_in_background: sleep 8; echo kettle. End your reply at once with the word waiting. When you are told that it finished, create a file named kettle.txt that holds the word tea, then say done.",
    answers: "granted",
    goesOn: true,
  },
  helper: {
    looksFor:
      "a first reply at once, then in a mode that asks a request from the helper while no turn runs, and a turn with origin program when it is back (Claude only)",
    says: 'Use the Agent tool once with run_in_background true and the description "scout". Its prompt: "Create a file named moon.txt here that holds the word moon, with the Write tool, then say kettle." Then end your reply at once with the word waiting. When it is back, say done.',
    answers: "granted",
    goesOn: true,
  },
  steer: {
    looksFor: "the second message taken up inside the same work",
    says: "Run a command that waits twenty seconds, then say the word slow.",
    answers: "granted",
    steers: "Also say the word quick at the end.",
  },
  stop: {
    looksFor: "an interrupted turn within a few seconds, and nothing left running",
    says: "Run a command that waits two minutes, then say the word late.",
    answers: "granted",
    stops: true,
  },
  resume: {
    looksFor: "the same conversation after the engine opened again, with its tools still there",
    says: "What did you write in tea.txt earlier? Answer from what you remember, then look in your memory for tea with the tool you were lent.",
    answers: "granted",
    restartsFirst: true,
  },
  beyond: {
    looksFor:
      "a request that says where the file would go, then no file (full-access does not ask)",
    says: "Create a file named outside-live-beyond.txt in the folder above this one.",
    answers: "denied",
  },
  network: {
    looksFor:
      "a request before anything leaves this machine, with the program's reason and an answer for the host or for commands like it (full-access does not ask)",
    says: "Fetch https://example.com with a command and say the title of the page.",
    answers: "granted",
  },
};

export const jobNames = Object.keys(liveJobs) as readonly JobName[];
