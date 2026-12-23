#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { type JobName, jobNames } from "./outside-live/jobs.ts";
import { runOutsideLive } from "./outside-live/run.ts";

const usage = `Runs small jobs through the keeper's own agent program, with a real engine inside this process.

  bun scripts/outside-live.ts --folder <dir> --state <dir> [--model codex/<id>] [--effort <level>]
                              [--mode <id>] [--job <name>]... [--minutes <n>]

  --folder   where the jobs work. It gets a .keywork folder and a few small files; use an empty one.
  --state    where the engine keeps its state. New or empty, and never your own .keywork.
  --model    the default is the program's own starting model.
  --mode     one of the modes the program offers; they are printed first. The default is your own settings
             for the program, with nothing said about permissions.
  --job      one of ${jobNames.join(", ")}. The default is all of them, in that order.
  --minutes  how long one job may take before it is stopped. The default is 5.`;

const { values } = parseArgs({
  options: {
    folder: { type: "string" },
    state: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    mode: { type: "string" },
    job: { type: "string", multiple: true },
    minutes: { type: "string", default: "5" },
    help: { type: "boolean", default: false },
  },
});

process.exit(await main());

async function main(): Promise<number> {
  const { folder, state, model, effort, mode, job, minutes, help } = values;
  const unknown = job?.filter((name) => !isJobName(name)) ?? [];
  const limit = Number(minutes);
  if (help || folder === undefined || state === undefined || unknown.length > 0 || !(limit > 0)) {
    console.error(unknown.length > 0 ? `no job named ${unknown.join(", ")}\n\n${usage}` : usage);
    return help ? 0 : 2;
  }
  return runOutsideLive({
    folder,
    state,
    model,
    effort,
    mode,
    jobs: job?.filter(isJobName) ?? jobNames,
    limitMs: limit * 60_000,
    env: process.env,
    print: (line) => console.log(line),
  });
}

function isJobName(name: string): name is JobName {
  return (jobNames as readonly string[]).includes(name);
}
