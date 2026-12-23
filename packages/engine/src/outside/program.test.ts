import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processExists } from "../proc.ts";
import { type FakeStep, installOutsideProgram } from "../testing/index.ts";
import { Leashes } from "./leash.ts";
import { RequestPeer } from "./lines.ts";
import { findProgram, RunningProgram } from "./program.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "keywork-outside-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("findProgram", () => {
  it("looks through the shim a package manager leaves on Windows, and finds nothing that is not there", () => {
    const { command, searchPath } = installOutsideProgram(dir, "oracle", { turns: [] });
    if (process.platform === "win32") {
      expect(command.args).toEqual([join(dir, "oracle.mjs")]);
      expect(command.file.toLowerCase()).toMatch(/node\.exe$/);
    } else {
      expect(command).toMatchObject({ file: join(dir, "oracle"), args: [] });
    }
    expect(findProgram("nobody", { PATH: searchPath })).toBeUndefined();
  });
});

describe("RunningProgram", () => {
  it("takes the program's own children with it, even when it will not say goodbye", async () => {
    const shim = installOutsideProgram(dir, "oracle", {
      staysAfterGoodbye: true,
      turns: [[{ grandchild: true }, { until: "stopped" }]],
    });
    const { program } = await begun(shim.command);
    const pids = await vi.waitUntil(() => (shim.pids().length === 2 ? shim.pids() : undefined), {
      timeout: 10_000,
    });
    expect(pids.every(processExists)).toBe(true);
    await program.close();
    await vi.waitUntil(() => !pids.some(processExists), { timeout: 10_000 });
  });

  it("says how it ended with what it last complained of, and no account in it", async () => {
    const complaint =
      "no plan for keeper@example.com, token made-up-secret-012345678901234567890123456789";
    const { ended } = await begun(
      installOutsideProgram(dir, "oracle", { turns: [[{ exit: 3, stderr: complaint }]] }).command,
    );
    const { message } = await ended;
    expect(message).toContain("oracle stopped with exit code 3: no plan for (address)");
    expect(message).toContain("token (hidden)");
    expect(message).not.toMatch(/keeper@|made-up-secret/);
  });

  it("stops a program that floods it, and hears the lines on both sides of a pause", async () => {
    const line = '{"method":"half","params":{"whole":true}}\n';
    const steps: FakeStep[] = [
      { raw: line.slice(0, 12) },
      { raw: line.slice(12) },
      { flood: 33 * 1_048_576 },
      { until: "stopped" },
    ];
    const { ended, noticed } = await begun(
      installOutsideProgram(dir, "oracle", { turns: [steps] }).command,
    );
    expect((await ended).message).toContain("without a line end");
    expect(noticed).toHaveBeenCalledWith("half", { whole: true });
  });
});

describe("Leashes", () => {
  it("says once that programs could not be tied, and goes on", async () => {
    const leashes = new Leashes("win32", () => Promise.reject(new Error("no kernel here")));
    const notice = vi.fn();
    await leashes.ready();
    expect(leashes.hold(1, notice)).toBeUndefined();
    expect(leashes.hold(2, notice)).toBeUndefined();
    expect(notice).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform === "win32")(
    "ends the program when the engine itself is ended by force",
    async () => {
      const shim = installOutsideProgram(dir, "oracle", { staysAfterGoodbye: true, turns: [] });
      const module = fileURLToPath(new URL("./program.ts", import.meta.url)).replaceAll("\\", "/");
      const owner = spawn(
        "bun",
        [
          "-e",
          `console.log(process.pid);
           const { RunningProgram } = await import(${JSON.stringify(module)});
           const { command, cwd } = JSON.parse(process.env.OUTSIDE_TEST);
           await RunningProgram.start(command, { cwd, args: ["app-server"], notice: console.log }, { heard() {}, ended() {} });
           setInterval(() => {}, 1000);`,
        ],
        {
          env: {
            ...process.env,
            OUTSIDE_TEST: JSON.stringify({ command: shim.command, cwd: dir }),
          },
          stdio: ["ignore", "pipe", "inherit"],
          windowsHide: true,
        },
      );
      let said = "";
      owner.stdout.on("data", (chunk) => {
        said += String(chunk);
      });
      const [pid = 0] = await vi.waitUntil(
        () => (shim.pids().length === 1 ? shim.pids() : undefined),
        { timeout: 15_000 },
      );
      const [engine] = said.trim().split("\n").map(Number);
      process.kill(engine ?? 0, "SIGKILL");
      await vi.waitUntil(() => !processExists(pid), { timeout: 10_000 });
      expect(said.trim()).toBe(String(engine));
    },
    40_000,
  );
});

async function begun(command: Parameters<typeof RunningProgram.start>[0]) {
  const noticed = vi.fn();
  let end: (reason: Error) => void = () => undefined;
  const ended = new Promise<Error>((resolve) => {
    end = resolve;
  });
  let program: RunningProgram | undefined;
  const peer = new RequestPeer((message) => program?.send(message), {
    noticed,
    asked: () => undefined,
  });
  program = await RunningProgram.start(
    command,
    { cwd: dir, args: ["app-server"] },
    { heard: (message) => peer.take(message), ended: end },
  );
  await peer.request("initialize", {});
  await peer.request("thread/start", { cwd: dir });
  await peer.request("turn/start", {});
  return { program, ended, noticed };
}
