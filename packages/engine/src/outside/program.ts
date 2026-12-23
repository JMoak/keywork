import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { resolveOnPath, spawnResolved } from "../lsp/path.ts";
import { killTree, within } from "../proc.ts";
import { scrubbedEnv } from "../tools/command-run.ts";
import { type Leash, Leashes } from "./leash.ts";
import { encodeLine, LineReader } from "./lines.ts";

export interface ProgramCommand {
  readonly name: string;
  readonly file: string;
  readonly args: readonly string[];
}

export interface ProgramOptions {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly notice?: ((text: string) => void) | undefined;
}

export interface ProgramHandlers {
  heard(message: unknown): void;
  ended(reason: Error): void;
}

export class ProgramEndedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProgramEndedError";
  }
}

export function findProgram(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ProgramCommand | undefined {
  const searchPath = pathOf(env);
  const file = resolveOnPath(name, searchPath, platform);
  if (file === undefined) return undefined;
  return behindShim(name, file, searchPath, platform) ?? { name, file, args: [] };
}

export class RunningProgram {
  static async start(
    command: ProgramCommand,
    options: ProgramOptions,
    handlers: ProgramHandlers,
  ): Promise<RunningProgram> {
    await leashes.ready();
    const child = spawnResolved(command.file, [...command.args, ...options.args], {
      cwd: options.cwd,
      env: scrubbedEnv(options.env ?? process.env),
    });
    const leash = leashes.hold(child.pid, options.notice);
    return new RunningProgram(command.name, child, leash, handlers);
  }

  private readonly exited: Promise<void>;
  private errorTail = "";
  private over = false;
  private ending: Promise<void> | undefined;

  private constructor(
    private readonly name: string,
    private readonly child: ChildProcess,
    private readonly leash: Leash | undefined,
    private readonly handlers: ProgramHandlers,
  ) {
    this.exited = new Promise((done) => {
      child.once("exit", () => done());
      child.once("error", () => done());
    });
    const reader = new LineReader(
      (message) => this.hear(message),
      (flood) => {
        this.finish(new ProgramEndedError(`${name} was stopped: ${flood.message}`));
        void this.kill().catch(() => undefined);
      },
    );
    child.stdin?.on("error", () => {});
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => reader.receive(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.errorTail = (this.errorTail + chunk).slice(-errorTailChars);
    });
    child.once("error", (cause) =>
      this.finish(new ProgramEndedError(`${name} did not start: ${cause.message}`)),
    );
    const drained = new Promise<void>((done) => child.once("close", () => done()));
    child.once("exit", async (code, signal) => {
      await within(drained, drainGraceMs);
      this.finish(new ProgramEndedError(this.endedAs(code, signal)));
      void this.kill().catch(() => undefined);
    });
  }

  get running(): boolean {
    return !this.over;
  }

  send(message: unknown): void {
    if (!this.over) this.child.stdin?.write(encodeLine(message));
  }

  async close(): Promise<void> {
    this.child.stdin?.end();
    await within(this.exited, closeGraceMs);
    await this.kill();
  }

  kill(): Promise<void> {
    this.ending ??= this.endTree();
    return this.ending;
  }

  private async endTree(): Promise<void> {
    this.leash?.end();
    if (this.leash !== undefined && (await within(this.exited, closeGraceMs))) return;
    await killTree(this.child, this.exited).catch((cause: unknown) => {
      if (this.child.exitCode === null && this.child.signalCode === null) throw cause;
    });
  }

  private hear(message: unknown): void {
    if (!this.over) this.handlers.heard(message);
  }

  private finish(reason: Error): void {
    if (this.over) return;
    this.over = true;
    this.handlers.ended(reason);
  }

  private endedAs(code: number | null, signal: NodeJS.Signals | null): string {
    const how = signal !== null ? `was ended by ${signal}` : `stopped with exit code ${code}`;
    const said = withoutAccountDetails(this.errorTail).trim();
    return said === "" ? `${this.name} ${how}` : `${this.name} ${how}: ${said}`;
  }
}

export function withoutAccountDetails(text: string): string {
  return text.replace(mailAddress, "(address)").replace(longSecret, "(hidden)");
}

const errorTailChars = 400;
const closeGraceMs = 2_000;
const drainGraceMs = 500;
const mailAddress = /[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g;
const longSecret = /[A-Za-z0-9_\-.]{40,}/g;

const leashes = new Leashes();

function pathOf(env: NodeJS.ProcessEnv): string | undefined {
  const name = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  return name === undefined ? undefined : env[name];
}

function behindShim(
  name: string,
  file: string,
  searchPath: string | undefined,
  platform: NodeJS.Platform,
): ProgramCommand | undefined {
  if (platform !== "win32" || extname(file).toLowerCase() !== ".cmd") return undefined;
  const target = shimTarget(file);
  if (target === undefined) return undefined;
  if (extname(target).toLowerCase() === ".exe") return { name, file: target, args: [] };
  const beside = join(dirname(file), "node.exe");
  const node = existsSync(beside) ? beside : resolveOnPath("node", searchPath, platform);
  return node === undefined ? undefined : { name, file: node, args: [target] };
}

const packageShimTarget = /"%(?:~dp0|dp0%)\\?([^"%]+\.(?:[cm]?js|exe))"\s+%\*/i;

function shimTarget(file: string): string | undefined {
  try {
    const relative = packageShimTarget.exec(readFileSync(file, "utf8"))?.[1];
    if (relative === undefined) return undefined;
    const target = resolve(dirname(file), relative);
    return existsSync(target) ? target : undefined;
  } catch {
    return undefined;
  }
}
