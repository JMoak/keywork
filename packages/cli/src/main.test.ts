import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MockProvider,
  outsideHistoryOf,
  type Provider,
  retellingOf,
  SessionStore,
  textMessage,
  textTurn,
} from "@keywork/engine";
import { installClaude } from "@keywork/engine/testing";
import { contractVersion } from "@keywork/server";
import {
  TrustStore,
  writeNamedWorkspaceDeclaration,
  writeWorkspaceDeclaration,
} from "@keywork/shared";
import { scratchDirs } from "@keywork/shared/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cliVersion } from "./index.ts";
import { composeInference } from "./inference/runtime.ts";
import { type MainSeams, main, runUntilSwitch } from "./main.ts";
import { defaultSessionDir } from "./paths.ts";
import { fileWorkspaceRecall } from "./workspaces.ts";

const tempDir = scratchDirs("keywork-main-");
const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let home = "";

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "keywork-main-home-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterAll(async () => {
  process.env.HOME = savedHome.HOME;
  process.env.USERPROFILE = savedHome.USERPROFILE;
  await rm(home, { recursive: true, force: true });
});

interface Invocation {
  code: number;
  out: string[];
  err: string[];
}

async function invoke(argv: string[], seams: MainSeams = {}): Promise<Invocation> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    cwd: seams.cwd ?? (await tempDir()),
    env: {},
    interactive: false,
    print: (line) => out.push(line),
    printError: (line) => err.push(line),
    ...seams,
  });
  return { code, out, err };
}

const stackFrame = /^\s+at /m;

describe("main(argv) usage contract", () => {
  const table: [argv: string[], code: number, stream: "out" | "err", needle: string][] = [
    [["run", "x", "--nope"], 2, "err", "keywork run: Unknown option '--nope'"],
    [["sessions", "--bogus-flag"], 2, "err", "keywork: Unknown option '--bogus-flag'"],
    [["--help"], 0, "out", "Usage:"],
    [["frobnicate"], 2, "err", 'unknown command "frobnicate"'],
    [[], 2, "err", "no command given and no terminal attached"],
    [["run"], 2, "err", "keywork run needs a prompt"],
    [["serve", "--port", "http"], 2, "err", "keywork serve: --port wants a whole number"],
    [["run", "hi"], 3, "err", "keywork connect"],
    [["sessions", "bogus"], 2, "err", 'keywork sessions: unknown subcommand "bogus"'],
  ];

  it.each(table)("%j exits %i", async (argv, code, stream, needle) => {
    const result = await invoke(argv);
    expect(result.code).toBe(code);
    expect(result[stream].join("\n")).toContain(needle);
    expect(result.err.join("\n")).not.toMatch(stackFrame);
  });

  const attachTable: [argv: string[], code: number, needle: string][] = [
    [["attach", "--pane", "bogus"], 2, 'keywork attach: no pane kind named "bogus"'],
    [["attach", "--pane", "terminal"], 2, "keywork attach: the terminal pane runs a shell"],
    [["attach", "--pane", "session-tree"], 1, "keywork attach: no server ticket at"],
  ];

  it.each(attachTable)("%j exits %i at a terminal", async (argv, code, needle) => {
    const result = await invoke(argv, { interactive: true });
    expect(result.code).toBe(code);
    expect(result.err.join("\n")).toContain(needle);
    expect(result.err.join("\n")).not.toMatch(stackFrame);
  });

  it("keeps run's JSON contract for a bad flag: one run.finished usage line, exit 2", async () => {
    const { code, out, err } = await invoke(["run", "--json", "x", "--nope"]);
    expect(code).toBe(2);
    expect(err).toEqual([]);
    expect(out.map((line) => JSON.parse(line))).toEqual([
      {
        type: "run.finished",
        outcome: "usage",
        exitCode: 2,
        error: expect.stringContaining("keywork run: Unknown option '--nope'"),
      },
    ]);
  });
});

describe("main(argv) dispatches one call per command", () => {
  const table: [argv: string[], code: number, stream: "out" | "err", needle: string][] = [
    [["panes"], 2, "err", "panes needs a terminal"],
    [["chat"], 2, "err", "chat needs a terminal"],
  ];

  it.each(table)("%j exits %i", async (argv, code, stream, needle) => {
    const result = await invoke(argv);
    expect(result.code).toBe(code);
    expect(result[stream].join("\n")).toContain(needle);
  });

  it("chat in a terminal refuses without a provider and points at connect", async () => {
    const { code, err } = await invoke(["chat"], { interactive: true });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("keywork connect");
  });
});

describe("keywork serve in a folder while no model is connected", () => {
  it("refuses, and points at connect", async () => {
    const env = { PATH: await tempDir() };
    const { code, err } = await invoke(["serve", "--port", "0"], { env });
    expect(code).toBe(3);
    expect(err.join("\n")).toContain("no inference provider is configured");
  });

  it("opens when an agent program is installed, since that can work there", async () => {
    const { searchPath } = installClaude(await tempDir(), { turns: [] });
    const open = Promise.withResolvers<void>();
    const running = invoke(["serve", "--port", "0"], {
      env: { PATH: searchPath },
      print: (line) => {
        if (line.includes("listening on ")) open.resolve();
      },
    });
    const ended = running.then(({ err }) => {
      throw new Error(`it did not open: ${err.join("\n")}`);
    });
    await Promise.race([open.promise, ended]);
    ended.catch(() => undefined);
    process.emit("SIGINT", "SIGINT");
    expect((await running).code).toBe(0);
  });
});

describe("main(argv) composes inference only for the commands that need it", () => {
  async function withPoisonedUserConfig<T>(body: () => Promise<T>): Promise<T> {
    const configFile = join(home, ".keywork", "keywork.json");
    await mkdir(join(home, ".keywork"), { recursive: true });
    await writeFile(configFile, JSON.stringify({ permissions: { tools: { bash: "maybe" } } }));
    try {
      return await body();
    } finally {
      await rm(configFile, { force: true });
    }
  }

  it("prints the release version and the contract the server speaks on one line", async () => {
    const { code, out, err } = await invoke(["--version"]);
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([`keywork ${cliVersion} · contract ${contractVersion}`]);
    expect(out[0]).toMatch(/^keywork \d+\.\d+\.\d+ · contract \d+\.\d+$/);
  });

  it("help, version, sessions, workspace, trust and doctor never load config or inference", async () => {
    let composed = 0;
    const seams: MainSeams = {
      composeInference: (inputs) => {
        composed += 1;
        return composeInference(inputs);
      },
    };
    await withPoisonedUserConfig(async () => {
      for (const argv of [
        ["--help"],
        ["--version"],
        ["sessions", "list"],
        ["workspace"],
        ["trust"],
      ]) {
        expect((await invoke(argv, seams)).code).toBe(0);
      }
      expect((await invoke(["doctor"], seams)).code).toBe(0);
      expect(composed).toBe(0);
      await expect(invoke(["run", "hi"], seams)).rejects.toThrow(/permissions/);
    });
  });
});

describe("main(argv) threads global flags to the subcommands", () => {
  it("sessions handoff reads an empty history without preparing a home or model", async () => {
    const root = await tempDir();
    const dir = await tempDir();
    const store = await SessionStore.create(join(dir, "only.jsonl"), dir);
    await store.appendModelChange("codex", "default");
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    try {
      const { code, out, err } = await invoke(
        ["sessions", "handoff", store.header.id, "--session-dir", dir, "--json"],
        {
          composeInference: () => {
            throw new Error("reached inference");
          },
        },
      );
      expect(await readdir(root)).toEqual([]);
      expect(await readdir(dir)).toEqual(["only.jsonl"]);
      expect(err).toEqual([]);
      expect(code).toBe(0);
      expect(JSON.parse(out.join("\n"))).toMatchObject({
        sessionId: store.header.id,
        retelling: null,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sessions handoff never falls back to another workspace", async () => {
    const cwd = await tempDir();
    writeWorkspaceDeclaration(cwd, { name: "Preview" });
    const file = join(defaultSessionDir(cwd), "saved.jsonl");
    const store = await SessionStore.create(file, cwd);
    await store.append(textMessage("user", "for the default workspace"));
    fileWorkspaceRecall().remember(cwd, "gone");
    const args = ["sessions", "handoff", store.header.id, "--json"];

    const missing = await invoke(args, { cwd });
    expect(missing.code).toBe(2);
    expect(missing.out).toEqual([]);
    const chosen = await invoke([...args, "--workspace", "default"], { cwd });
    expect(chosen.code).toBe(0);
    expect(JSON.parse(chosen.out.join("\n")).retelling).toBe(retellingOf(outsideHistoryOf(store)));
  });

  it("sessions list --json prints JSON", async () => {
    const { code, out } = await invoke(["sessions", "list", "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(out.join("\n"))).toEqual([]);
  });

  it("run --workspace <slug> reads that workspace's vault and writes its session dir", async () => {
    const cwd = await tempDir();
    await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
    await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "main" }));
    writeNamedWorkspaceDeclaration(cwd, "foo", { name: "Foo" });
    const fooVault = join(cwd, ".keywork", "workspaces", "foo", "memory");
    await writeFile(join(fooVault, "MEMORY.md"), "- [[Foo Rule]]\n");
    await writeFile(
      join(fooVault, "Foo Rule.md"),
      "---\nprovenance: user\npinned: true\n---\nFoo sessions answer in haiku.\n",
    );
    new TrustStore().trust(cwd);
    const systemPrompts: string[] = [];

    const { code, out } = await invoke(["run", "hi", "--workspace", "foo", "--debug"], {
      cwd,
      env: { KEYWORK_OPENAI_API_KEY: "test-key" },
      composeInference: (inputs) => ({
        ...composeInference(inputs),
        provider: () => recordingProvider(systemPrompts),
      }),
    });

    expect(code).toBe(0);
    expect(out).toEqual(["ok"]);
    expect(systemPrompts[0]).toContain("Foo sessions answer in haiku.");
    expect(await readdir(join(defaultSessionDir(cwd, "foo"), "debug"))).toHaveLength(1);
    await expect(readdir(defaultSessionDir(cwd))).rejects.toThrow();
  });
});

describe("runUntilSwitch", () => {
  it("rejects when opening panes fails instead of hanging", async () => {
    await expect(
      runUntilSwitch(async () => {
        throw new Error("extensions dir unreadable");
      }),
    ).rejects.toThrow("extensions dir unreadable");
  });
});

function recordingProvider(systemPrompts: string[]): Provider {
  const inner = new MockProvider([textTurn("ok")]);
  return {
    name: inner.name,
    stream: (request) => {
      systemPrompts.push(request.systemPrompt);
      return inner.stream(request);
    },
  };
}

describe("--workspace on run and chat", () => {
  it("run refuses an unknown slug as a typed usage failure, exit 2, on the JSON stream too", async () => {
    const cwd = await tempDir();
    const plain = await invoke(["run", "hi", "--workspace", "ghost"], { cwd });
    expect(plain.code).toBe(2);
    expect(plain.err.join("\n")).toContain('keywork run: no workspace named "ghost" here');
    expect(plain.err.join("\n")).not.toContain("opening the default");

    const json = await invoke(["run", "hi", "--workspace", "ghost", "--json"], { cwd });
    expect(json.code).toBe(2);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({
      type: "run.finished",
      outcome: "usage",
      exitCode: 2,
      error: expect.stringContaining('no workspace named "ghost"'),
    });
  });

  it("run accepts the word default as the default slot and a declared slug as itself", async () => {
    const cwd = await tempDir();
    writeNamedWorkspaceDeclaration(cwd, "foo", { name: "Foo" });
    const chosen = await invoke(["run", "hi", "--workspace", "default"], { cwd });
    expect(chosen.code).toBe(3);
    const named = await invoke(["run", "hi", "--workspace", "foo"], { cwd });
    expect(named.code).toBe(3);
    expect([...chosen.err, ...named.err].join("\n")).not.toContain("no workspace named");
  });
});
