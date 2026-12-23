import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnResolved } from "../lsp/path.ts";
import { killTree } from "../proc.ts";
import { scrubbedEnv } from "../tools/command-run.ts";
import { type ControlHandlers, ControlPeer } from "./claude-lines.ts";
import { modeArgs } from "./claude-modes.ts";
import { type LinkLooking, SessionUnknownError, type TurnSettings } from "./dialect.ts";
import { type Fields, fieldsOf, listIn, textIn } from "./fields.ts";
import { ProgramEndedError, RunningProgram, withoutAccountDetails } from "./program.ts";

export interface Greeted {
  readonly peer: ControlPeer;
  readonly program: RunningProgram;
  readonly greeting: Fields;
}

export interface Greeting {
  readonly args: readonly string[];
  readonly withinMs: number;
  readonly appended?: string | undefined;
  readonly lends?: readonly string[] | undefined;
  readonly handlers: ControlHandlers;
  readonly signal?: AbortSignal | undefined;
  ended?(reason: Error): void;
}

export async function greeted(looking: LinkLooking, greeting: Greeting): Promise<Greeted> {
  const handed = handedOver(greeting);
  if (handed.length === 0) return begun(looking, greeting, greeting.args);
  const dir = await mkdtemp(join(tmpdir(), "keywork-claude-"));
  try {
    const written = handed.map(async ({ flag, name, content }) => {
      const file = join(dir, name);
      await writeFile(file, content, { mode: 0o600 });
      return [flag, file];
    });
    const pointing = (await Promise.all(written)).flat();
    return await begun(looking, greeting, [...greeting.args, ...pointing]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface HandedOver {
  readonly flag: string;
  readonly name: string;
  readonly content: string;
}

function handedOver({ appended = "", lends = [] }: Greeting): HandedOver[] {
  const instructions = {
    flag: "--append-system-prompt-file",
    name: "creature.md",
    content: appended,
  };
  const servers = { flag: "--mcp-config", name: "lent.json", content: serversNamed(lends) };
  return [
    ...(appended.trim() === "" ? [] : [instructions]),
    ...(lends.length === 0 ? [] : [servers]),
  ];
}

// A server of this kind is spoken to over the program's own input and output.
function serversNamed(names: readonly string[]): string {
  const servers = names.map((name) => [name, { type: "sdk", name }]);
  return JSON.stringify({ mcpServers: Object.fromEntries(servers) });
}

export function conversationArgs(settings: TurnSettings, session: SessionChoice): string[] {
  const { model, effort, mode } = settings;
  return [
    ...speaking,
    "--include-partial-messages",
    "--replay-user-messages",
    ...(model === undefined || model === ownModel ? [] : ["--model", model]),
    ...(effort === undefined ? [] : ["--effort", effort]),
    ...modeArgs(mode),
    ...("resume" in session ? ["--resume", session.resume] : ["--session-id", session.begin]),
  ];
}

export type SessionChoice = { readonly resume: string } | { readonly begin: string };

export const ownModel = "default";

const speaking = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--permission-prompt-tool",
  "stdio",
];

// A look is Stead's own question, so none of the keeper's hooks or servers are started for it.
export const lookingArgs = [...speaking, "--safe-mode", "--no-session-persistence"];

export async function versionOf({
  command,
  cwd,
  answerMs,
}: LinkLooking): Promise<string | undefined> {
  const child = spawnResolved(command.file, [...command.args, "--version"], {
    cwd,
    env: scrubbedEnv(ownEnv()),
  });
  const closed = new Promise<void>((done) => {
    child.once("close", () => done());
    child.once("error", () => done());
  });
  let said = "";
  child.stdin?.on("error", () => undefined).end();
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    said += chunk;
  });
  const late = setTimeout(() => void killTree(child, closed).catch(() => undefined), answerMs);
  await closed;
  clearTimeout(late);
  return /\d+\.\d+\.\d+\S*/.exec(said)?.[0];
}

export function keyKeptBack(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return Object.keys(env).find((name) => keys.has(name.toUpperCase()) && env[name] !== "");
}

/**
 * A key in the engine's environment is the engine's. Passed on, it would pay for Claude in place of
 * the sign-in the keeper gave the program, so it stays behind together with the address it belongs to.
 */
function ownEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = keyKeptBack(env) === undefined ? outerSession : keyAndItsAddress;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !kept.has(name.toUpperCase())));
}

const keys: ReadonlySet<string> = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);

// What a Claude Code session gives the programs it starts. An engine started from one is not part of it.
const outerSession: ReadonlySet<string> = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
]);

const keyAndItsAddress: ReadonlySet<string> = new Set([
  ...outerSession,
  ...keys,
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
]);

async function begun(
  looking: LinkLooking,
  { withinMs, lends = [], handlers, signal, ended }: Greeting,
  args: readonly string[],
): Promise<Greeted> {
  signal?.throwIfAborted();
  let program: RunningProgram | undefined;
  let complaint: string | undefined;
  const peer = new ControlPeer((line) => program?.send(line), {
    ...handlers,
    heard: (line) => {
      complaint ??= complaintIn(line);
      handlers.heard(line);
    },
  });
  program = await RunningProgram.start(
    looking.command,
    { cwd: looking.cwd, args, env: ownEnv(), notice: looking.notice },
    {
      heard: (message) => peer.take(message),
      ended: (reason) => {
        peer.close(reason);
        ended?.(reason);
      },
    },
  );
  const started = program;
  const cut = () => {
    peer.close(new Error("stopped before it began"));
    void started.kill().catch(() => undefined);
  };
  signal?.addEventListener("abort", cut, { once: true });
  try {
    const says = lends.length === 0 ? {} : { sdkMcpServers: lends };
    const greeting = await peer.request("initialize", says, withinMs);
    return { peer, program: started, greeting: fieldsOf(greeting) };
  } catch (cause) {
    await started.kill().catch(() => undefined);
    signal?.throwIfAborted();
    throw startFailure(cause, complaint, args);
  } finally {
    signal?.removeEventListener("abort", cut);
  }
}

function complaintIn(line: Fields): string | undefined {
  if (line.type !== "result" || line.is_error !== true) return undefined;
  const said = listIn(line, "errors").filter((error) => typeof error === "string");
  return said.length > 0 ? said.join(" · ") : textIn(line, "result");
}

function startFailure(cause: unknown, complaint: string | undefined, args: readonly string[]) {
  if (!(cause instanceof ProgramEndedError)) return cause;
  const why = withoutAccountDetails(complaint ?? cause.message);
  const resumed = args[args.indexOf("--resume") + 1];
  if (args.includes("--resume") && noSuchConversation.test(why)) {
    return new SessionUnknownError(resumed ?? "");
  }
  return complaint === undefined ? cause : new ProgramEndedError(`claude did not start: ${why}`);
}

const noSuchConversation = /no conversation found/i;
