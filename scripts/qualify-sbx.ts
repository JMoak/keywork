#!/usr/bin/env bun
// Opt-in live qualification of the installed sbx: never part of `bun run test` or `bun run check`.
import { randomBytes } from "node:crypto";
import { appendFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  type CliRunner,
  environmentSecrets,
  type Invocation,
  modelProviderBrokers,
  type Outcome,
  qualifiedSbxVersion,
  sbxProgram,
  sbxSubstrate,
  spawnRunner,
  workshopKitDir,
} from "../packages/engine/src/index.ts";
import { driveLifecycle } from "../packages/engine/src/workshop/testing.ts";

const usage = `bun scripts/qualify-sbx.ts --live [--out <transcript.json>] [--names <file>] [--state <dir>]

Drives one workshop through the sbx adapter against the sbx installed here and rewrites the
recorded transcript the adapter's tests replay. To qualify a new sbx, move qualifiedSbxVersion in
packages/engine/src/workshop/sbx.ts to it first; the adapter refuses any other version.

It makes one local sandbox named stead-quill-<hex>, hands it a made-up credential, and removes it
again. It never runs reset, prune, run, login, logout or daemon, never touches the cloud, and never
changes a rule or secret outside that one sandbox.`;

const fixture = new URL(
  "../packages/engine/src/workshop/fixtures/sbx-lifecycle.transcript.json",
  import.meta.url,
);
const madeUpSecret = "not-a-key-stead-q-qualify";
const unfinished: Outcome = { code: -1, stdout: "", stderr: "", timedOut: false };
const forbiddenVerbs = new Set([
  "reset",
  "prune",
  "run",
  "tui",
  "login",
  "logout",
  "move",
  "attach",
  "ttl",
  "schedule",
  "volume",
  "settings",
  "mcp",
  "daemon",
  "template",
  "env",
  "setup",
]);

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    live: { type: "boolean", default: false },
    out: { type: "string" },
    names: { type: "string" },
    state: { type: "string" },
  },
});

if (!values.live) {
  console.log(usage);
  process.exit(2);
}

const program = sbxProgram();
const steps: RecordedStep[] = [];
const placeholders: string[] = [];
const timings: string[] = [];
const run = recording(guarded(spawnRunner(program)));
const stateDir = values.state ?? (await mkdtemp(join(tmpdir(), "stead-qualify-sbx-")));
const substrate = sbxSubstrate({
  run,
  stateDir,
  brokers: modelProviderBrokers(environmentSecrets({ OPENROUTER_API_KEY: madeUpSecret })),
  newPlaceholder: () => {
    const placeholder = `sbx-cs-stead-${randomBytes(9).toString("hex")}`;
    placeholders.push(placeholder);
    return placeholder;
  },
});

console.log(`qualifying ${program} against the pin ${qualifiedSbxVersion}; state in ${stateDir}`);
try {
  const seen = await driveLifecycle(substrate);
  const transcript = {
    recorded: new Date().toISOString().slice(0, 10),
    sbx: qualifiedSbxVersion,
    note: "Recorded from the real sbx by scripts/qualify-sbx.ts; the kit path and the made-up credential are replaced by {kit} and {secret}.",
    workshop: seen.id,
    placeholders,
    steps,
  };
  const out = values.out ?? fixture;
  await writeFile(out, `${JSON.stringify(transcript, null, 2)}\n`, "utf8");
  if (values.names !== undefined) {
    await appendFile(values.names, `  stead-${seen.id}: removed by the lifecycle's own remove\n`);
  }
  console.log(timings.join("\n"));
  console.log(`qualified: ${steps.length} sbx calls recorded to ${String(out)}`);
} catch (cause) {
  console.error(`not qualified: ${cause instanceof Error ? cause.message : String(cause)}`);
  await removeOwnSandbox();
  process.exitCode = 1;
}

interface RecordedStep {
  readonly args: readonly string[];
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly input?: string;
  readonly env?: Readonly<Record<string, string>>;
}

function recording(inner: CliRunner): CliRunner {
  return async (invocation) => {
    const started = performance.now();
    const slot = steps.push(stepOf(invocation, unfinished)) - 1;
    const outcome = await inner(invocation);
    const ms = Math.round(performance.now() - started);
    timings.push(`${String(ms).padStart(7)} ms  sbx ${invocation.args.slice(0, 3).join(" ")}`);
    await noteSandbox(invocation);
    steps[slot] = stepOf(invocation, outcome);
    return outcome;
  };
}

function stepOf(invocation: Invocation, outcome: Outcome): RecordedStep {
  return {
    args: invocation.args.map(placeheld),
    exit: outcome.code,
    stdout: scrubbed(outcome.stdout),
    stderr: scrubbed(outcome.stderr),
    ...(invocation.input !== undefined && { input: placeheld(invocation.input) }),
    ...(invocation.env !== undefined && { env: invocation.env }),
  };
}

function placeheld(text: string): string {
  if (text === workshopKitDir) return "{kit}";
  if (text === madeUpSecret) return "{secret}";
  return text;
}

function scrubbed(text: string): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const escaped = home.replaceAll("\\", "\\\\");
  return [home, escaped]
    .filter((path) => path.length > 3)
    .reduce((rest, path) => rest.replaceAll(path, "~"), text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>")
    .replaceAll(madeUpSecret, "{secret}")
    .replaceAll("\u2014", "-");
}

async function noteSandbox(invocation: Invocation): Promise<void> {
  const name = invocation.args[invocation.args.indexOf("--name") + 1];
  if (!invocation.args.includes("create") || name === undefined || values.names === undefined) {
    return;
  }
  await appendFile(
    values.names,
    `${name}  created ${new Date().toISOString()}  by scripts/qualify-sbx.ts\n`,
  );
}

async function removeOwnSandbox(): Promise<void> {
  const created = steps.find((step) => step.args.includes("create"));
  const name = created?.args[created.args.indexOf("--name") + 1];
  if (name === undefined) return;
  await spawnRunner(program)({ args: ["rm", "--force", name], timeoutMs: 60_000 });
  if (values.names !== undefined) {
    await appendFile(values.names, `  ${name}: removed after a failed qualification\n`);
  }
}

function guarded(inner: CliRunner): CliRunner {
  return async (invocation) => {
    const refusal = refusalOf(invocation.args);
    if (refusal !== undefined)
      throw new Error(
        `the qualification guard refused sbx ${invocation.args.join(" ")}: ${refusal}`,
      );
    return inner(invocation);
  };
}

function refusalOf(args: readonly string[]): string | undefined {
  const words = args.filter((arg) => arg !== "--no-input");
  const [verb = "", sub = ""] = words;
  if (args.includes("--cloud")) return "the cloud is out of bounds";
  if (forbiddenVerbs.has(verb)) return `${verb} is never run by the qualification`;
  if (verb === "policy" && !["ls", "log", "approval"].includes(sub) && !scopedToOwn(words)) {
    return "only rules scoped to its own stead-q sandbox";
  }
  if (verb === "secret" && !scopedToOwn(words)) return "only secrets scoped to its own sandbox";
  if (
    ["rm", "stop", "exec"].includes(verb) &&
    !ownSandbox(words.find((word, index) => index > 0 && !word.startsWith("-")))
  ) {
    return `${verb} only on its own stead-q sandbox`;
  }
  if (verb === "create" && !ownSandbox(words[words.indexOf("--name") + 1])) {
    return "create only a sandbox named stead-q...";
  }
  if (verb === "rm" && words.includes("--all")) return "never rm --all";
  return undefined;
}

function scopedToOwn(words: readonly string[]): boolean {
  return ownSandbox(words[words.indexOf("--sandbox") + 1]);
}

function ownSandbox(name: string | undefined): boolean {
  return name?.startsWith("stead-q") ?? false;
}
