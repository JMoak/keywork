import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { SandboxHost } from "../sandbox/host.ts";
import type { DisplayFrame } from "./display.ts";
import type { CliRunner, Invocation, Outcome } from "./runner.ts";
import { displayCommand, measureScript, qualifiedSbxVersion, qualifiedTemplate } from "./sbx.ts";
import { type WorkshopRequest, workshopSpecSchema } from "./spec.ts";
import type { MeasuredResources, WorkshopHealth, WorkshopSubstrate } from "./substrate.ts";

export const qualificationSpec: WorkshopRequest = {
  creature: "quill",
  substrate: "sbx",
  disks: { rootGb: 12, dockerGb: 4 },
  cpus: 1,
  memory: "1g",
  egress: [{ host: "example.org" }],
  brokers: ["openrouter"],
};

export interface LifecycleSeen {
  readonly id: string;
  readonly ready: string;
  readonly barn: string;
  readonly frame: DisplayFrame | undefined;
  readonly measured: MeasuredResources;
  readonly running: WorkshopHealth;
  readonly stopped: WorkshopHealth;
}

export async function driveLifecycle(substrate: WorkshopSubstrate): Promise<LifecycleSeen> {
  const workshop = await substrate.create(workshopSpecSchema.parse(qualificationSpec));
  await substrate.start(workshop);
  const ready = await substrate.exec(workshop, { run: "echo ready" });
  await substrate.files(workshop).write("notes/barn.md", "two doors\n");
  const barn = await substrate.files(workshop).read("notes/barn.md");
  const frame = await substrate.display(workshop)?.snapshot();
  const running = await substrate.health(workshop);
  const measured = await substrate.resources(workshop, running);
  await substrate.stop(workshop);
  const stopped = await substrate.health(workshop);
  await substrate.remove(workshop, true);
  await substrate.remove(workshop, false);
  return { id: workshop.id, ready: ready.stdout, barn, frame, measured, running, stopped };
}

export const refusingSandboxHost: SandboxHost = {
  platform: "darwin",
  home: "/home/keeper",
  env: {},
  bubblewrap: () => undefined,
  trial: async () => ({ ok: true }),
};

export type FakeStatus = "running" | "stopped" | "running (not responding)" | "starting";

export interface FakeSandbox {
  status: FakeStatus;
  readonly env: Record<string, string>;
  readonly files: Map<string, string>;
  readonly createdWith: Invocation;
}

export interface FakeRule {
  readonly id?: string;
  readonly scope: "global" | string;
  readonly decision: "allow" | "deny";
  readonly resource: string;
  readonly methods: readonly string[];
  readonly via?: string;
  readonly path?: string;
  readonly query?: string;
}

export interface FakeRefusal {
  readonly sandbox: string;
  readonly host: string;
  reason: string;
  count: number;
  readonly firstAt: string;
  lastAt: string;
}

export interface HeldSecret {
  readonly sandbox: string;
  readonly hosts: readonly string[];
  readonly env: string;
  readonly placeholder: string;
  readonly value: string;
}

export interface FakeSbxOptions {
  readonly version?: string;
  readonly globalAllows?: readonly string[];
  readonly startsAs?: readonly FakeStatus[];
  readonly display?: string;
  readonly refuse?: (args: readonly string[]) => string | undefined;
  readonly policyUnset?: boolean;
}

export interface FakeSbx {
  readonly run: CliRunner;
  readonly calls: Invocation[];
  readonly sandboxes: Map<string, FakeSandbox>;
  readonly rules: FakeRule[];
  readonly secrets: HeldSecret[];
  readonly templates: Map<string, Map<string, string>>;
  readonly refusals: FakeRefusal[];
  daemonRestarts(): number;
  idle(name: string): void;
  allows(sandbox: string, method: string, url: string): boolean;
}

export const fakeVersionLine = (version: string): string =>
  `sbx version v${version} 3df896d5784200e8dfe6dca28ebd7102fe064169\n`;

export function fakeSbx(options: FakeSbxOptions = {}): FakeSbx {
  const calls: Invocation[] = [];
  const sandboxes = new Map<string, FakeSandbox>();
  const rules: FakeRule[] = (options.globalAllows ?? []).map((resource) => ({
    scope: "global",
    decision: "allow",
    resource,
    methods: [],
  }));
  const secrets: HeldSecret[] = [];
  const refusals: FakeRefusal[] = [];
  const templates = new Map<string, Map<string, string>>();
  const startsAs = [...(options.startsAs ?? [])];
  let initialized = options.policyUnset !== true;
  let restarts = 0;
  let ruleCount = 0;

  const commands: Record<string, (args: readonly string[], invocation: Invocation) => Outcome> = {
    version: () => ok(fakeVersionLine(options.version ?? qualifiedSbxVersion)),
    df: () =>
      ok(`${JSON.stringify({ images: [{ names: [`docker.io/${qualifiedTemplate}`] }] })}\n`),
    ls: () => ok(listing(sandboxes)),
    policy: (args) => policy(args),
    create: (args, invocation) => {
      const name = valueAfter(args, "--name");
      if (sandboxes.has(name)) return failed(`sandbox ${name} already exists`);
      const image = valueAfter(args, "--kit-arg").replace(/^image=/, "");
      sandboxes.set(name, {
        status: "running",
        env: Object.fromEntries(valuesAfter(args, "-e").map(assignment)),
        files: new Map(templates.get(image) ?? []),
        createdWith: invocation,
      });
      for (const resource of kitAllowsIn(args[args.indexOf("--kit-arg") + 2] ?? "")) {
        ruleCount += 1;
        rules.push({
          id: `00000000-0000-4000-9000-${String(ruleCount).padStart(12, "0")}`,
          scope: name,
          decision: "allow",
          resource,
          methods: [],
          via: "provisioned",
        });
      }
      return ok(`\n  \u2713 Created sandbox ${name}\n`);
    },
    stop: (args) =>
      withSandbox(args[1], (sandbox) => {
        sandbox.status = "stopped";
        return ok(`Stopped sandbox ${args[1]}\n`);
      }),
    rm: (args) => {
      const name = args.at(-1) ?? "";
      for (let at = rules.length - 1; at >= 0; at -= 1) {
        if (rules[at]?.scope === name) rules.splice(at, 1);
      }
      return sandboxes.delete(name)
        ? ok(`Removed sandbox ${name}\n`)
        : failed(`no sandbox named ${name}`);
    },
    daemon: () => {
      restarts += 1;
      for (const sandbox of sandboxes.values()) sandbox.status = "stopped";
      return ok("");
    },
    secret: (args, invocation) => setCustom(args, invocation),
    exec: (args, invocation) => execIn(args, invocation),
    template: (args) => {
      if (args[1] === "save") {
        const from = sandboxes.get(args[2] ?? "");
        if (from === undefined) return notFound(args[2]);
        templates.set(args[3] ?? "", new Map(from.files));
        return ok(`Saved template docker.io/library/${args[3]}\n`);
      }
      if (args[1] === "rm") {
        return templates.delete(args[2] ?? "")
          ? ok(`Removed template ${args[2]}\n`)
          : failed(`no template ${args[2]}`);
      }
      return failed("unsupported template command");
    },
  };

  const run: CliRunner = async (invocation) => {
    calls.push(invocation);
    const refusal = options.refuse?.(invocation.args);
    if (refusal !== undefined) return failed(refusal);
    const args = withoutGlobalFlags(invocation.args);
    const handler = commands[args[0] ?? ""];
    if (handler === undefined)
      return { ...failed(`unknown command "${args[0]}" for "sbx"`), code: 1 };
    return handler(args, invocation);
  };

  return {
    run,
    calls,
    sandboxes,
    rules,
    secrets,
    templates,
    refusals,
    daemonRestarts: () => restarts,
    idle: (name) => {
      const sandbox = sandboxes.get(name);
      if (sandbox !== undefined) sandbox.status = "stopped";
    },
    allows,
  };

  function withSandbox(name: string | undefined, act: (sandbox: FakeSandbox) => Outcome): Outcome {
    const sandbox = sandboxes.get(name ?? "");
    return sandbox === undefined ? notFound(name) : act(sandbox);
  }

  function policy(args: readonly string[]): Outcome {
    const [, verb, kind] = args;
    if (verb === "init") {
      if (initialized) return failed("the global network policy is already initialized");
      initialized = true;
      return ok("Initialized global network policy deny-all\n");
    }
    if (!initialized) {
      return failed(
        "error: global network policy has not been initialized\n  try: sbx policy init <allow-all|balanced|deny-all>\n",
      );
    }
    if (verb === "ls") return ok(policyListing(rules));
    if (verb === "log") {
      const blocked = refusals
        .filter((row) => row.sandbox === args[2])
        .map((row) => ({
          sandbox_id: row.sandbox,
          host: row.host,
          proxy_type: "forward",
          reason: row.reason,
          count: row.count,
          first_seen: row.firstAt,
          last_seen: row.lastAt,
        }));
      return ok(`${JSON.stringify({ allowed: [], blocked })}\n`);
    }
    if (verb === "approval") return ok("[]\n");
    if (verb === "rm") {
      const id = valueAfter(args, "--id");
      const at = rules.findIndex((rule) => rule.id === id && id !== "");
      if (at >= 0) rules.splice(at, 1);
      return ok(at >= 0 ? `Removed rule ${id}\n` : "");
    }
    if (verb === "check") return checked(args);
    if ((verb !== "allow" && verb !== "deny") || kind !== "network")
      return failed("unsupported policy command");
    const scope = valueAfter(args, "--sandbox");
    const positional = args
      .slice(3)
      .filter((arg, index, all) => !arg.startsWith("--") && !valued.has(all[index - 1] ?? ""));
    const methods = valuesAfter(args, "--method").flatMap((method) => method.split(","));
    const path = valueAfter(args, "--path") || undefined;
    const query = valueAfter(args, "--query") || undefined;
    if (path?.includes("?")) {
      return failed("error: http path must not contain a query or fragment\n");
    }
    const added: string[] = [];
    for (const resource of positional.flatMap((list) => list.split(","))) {
      const id = `00000000-0000-4000-8000-${String(ruleCount + 1).padStart(12, "0")}`;
      ruleCount += 1;
      rules.push({
        id,
        scope,
        decision: verb,
        resource,
        methods,
        via: "added",
        ...(path !== undefined && { path }),
        ...(query !== undefined && { query }),
      });
      added.push(
        `Added rule ${id} to policy local (scope: sandbox:${scope}): ${verb} ${resource}\n`,
      );
    }
    return ok(added.join(""));
  }

  function checked(args: readonly string[]): Outcome {
    const sandbox = valueAfter(args, "--sandbox");
    const target =
      args
        .filter(
          (arg, index) => index > 2 && !arg.startsWith("-") && !valued.has(args[index - 1] ?? ""),
        )
        .at(-1) ?? "";
    if (args[2] === "http") {
      const allowed = allows(sandbox, valueAfter(args, "--method") || "GET", target);
      return {
        code: allowed ? 0 : 1,
        stdout: `${JSON.stringify({ allowed })}\n`,
        stderr: "",
        timedOut: false,
      };
    }
    const host = target.replace(/:\d+$/, "");
    const port = /:(\d+)$/.exec(target)?.[1];
    const verdict = decided(
      sandbox,
      undefined,
      host,
      port === undefined ? undefined : Number(port),
      "/",
      "",
    );
    const allowed = verdict === "allowed";
    return {
      code: allowed ? 0 : 1,
      stdout: `${JSON.stringify({ allowed })}\n`,
      stderr: "",
      timedOut: false,
    };
  }

  function allows(sandbox: string, method: string, url: string): boolean {
    const parsed = new URL(url);
    const port =
      parsed.port === "" ? (parsed.protocol === "http:" ? 80 : 443) : Number(parsed.port);
    return (
      decided(
        sandbox,
        method,
        parsed.hostname,
        port,
        canonicalPath(parsed.pathname),
        parsed.search.slice(1),
      ) === "allowed"
    );
  }

  function decided(
    sandbox: string,
    method: string | undefined,
    host: string,
    port: number | undefined,
    path: string,
    query: string,
  ): "allowed" | "denied" | "default" {
    const applying = rules.filter((rule) => rule.scope === "global" || rule.scope === sandbox);
    const matching = applying.filter((rule) => {
      const [pattern, rulePort] = splitPort(rule.resource);
      if (!hostGlob(pattern).test(host)) return false;
      if (rule.methods.length === 0) {
        return rulePort === undefined || port === undefined || rulePort === port;
      }
      if (method === undefined) return rule.decision === "allow" && port === undefined;
      if (!rule.methods.includes("ANY") && !rule.methods.includes(method)) return false;
      if (!pathGlob(rule.path ?? "/**").test(path)) return false;
      return rule.query === undefined || query.split("&").includes(rule.query);
    });
    if (matching.some((rule) => rule.decision === "deny")) return "denied";
    return matching.some((rule) => rule.decision === "allow") ? "allowed" : "default";
  }

  function fetched(name: string, text: string): Outcome | undefined {
    const url = /https?:\/\/[^\s'"]+/.exec(text)?.[0];
    if (url === undefined) return undefined;
    const method = /-X\s+([A-Z]+)/.exec(text)?.[1] ?? "GET";
    if (allows(name, method, url)) return ok("200\n");
    const parsed = new URL(url);
    const port =
      parsed.port === "" ? (parsed.protocol === "http:" ? 80 : 443) : Number(parsed.port);
    const host = `${parsed.hostname}:${port}`;
    const verdict = decided(
      name,
      method,
      parsed.hostname,
      port,
      canonicalPath(parsed.pathname),
      parsed.search.slice(1),
    );
    const reason =
      verdict === "denied" ? "Denied by local rule" : "No matching allow rule (default deny)";
    const at = new Date().toISOString();
    const row = refusals.find((each) => each.sandbox === name && each.host === host);
    if (row === undefined)
      refusals.push({ sandbox: name, host, reason, count: 1, firstAt: at, lastAt: at });
    else {
      row.count += 1;
      row.lastAt = at;
      row.reason = reason;
    }
    return ok(`403 Blocked by local rule for ${host}\n`);
  }

  function setCustom(args: readonly string[], invocation: Invocation): Outcome {
    if (args[1] !== "set-custom" || !args.includes("--value-stdin"))
      return failed("unsupported secret command");
    const sandbox = valueAfter(args, "--sandbox");
    const env = valueAfter(args, "--env");
    const placeholder = valueAfter(args, "--placeholder");
    secrets.push({
      sandbox,
      hosts: valuesAfter(args, "--host"),
      env,
      placeholder,
      value: invocation.input ?? "",
    });
    return ok(`Applied secret updates to sandbox ${sandbox}\n`);
  }

  function execIn(args: readonly string[], invocation: Invocation): Outcome {
    const separator = args.indexOf("--");
    const name = args.slice(1, separator).find((arg) => !arg.startsWith("-")) ?? "";
    const argv = args.slice(separator + 1);
    return withSandbox(name, (sandbox) => {
      const woke = sandbox.status === "stopped";
      if (woke) sandbox.status = startsAs.shift() ?? "running";
      if (sandbox.status !== "running")
        return { ...failed("sandbox is not responding"), code: 125 };
      const outcome = fetched(name, argv.join(" ")) ?? exec(sandbox, argv, invocation);
      return woke
        ? { ...outcome, stderr: `  \u2713 sandbox ${name} \u2014 started\n${outcome.stderr}` }
        : outcome;
    });
  }

  function exec(sandbox: FakeSandbox, given: readonly string[], invocation: Invocation): Outcome {
    const unset = given[0] === "env" && given[1] === "-u" ? given.slice(3) : given;
    const limit = unset[0] === "timeout" ? Number(unset[3]) : Number.POSITIVE_INFINITY;
    const argv = unset[0] === "timeout" ? unset.slice(4) : unset;
    const measures = (script: string | undefined) => script?.includes(measureScript) === true;
    if (argv[0] === "sudo") return ok(measures(argv.at(-1)) ? measuredInside : "");
    if (argv[0] === "sh" && argv[1] === "-c" && measures(argv[2])) return ok(measuredInside);
    if (argv[0] === "sh" && argv[2]?.includes('cat > "$1"')) {
      sandbox.files.set(argv[4] ?? "", invocation.input ?? "");
      return ok("");
    }
    const entered = argv[0] === "sh" && argv[1] === "-c" && argv[3] === "workshop";
    const cwd = entered ? (argv[4] ?? "/") : "/";
    const command = entered ? argv.slice(5) : argv;
    if (command.join(" ") === displayCommand.join(" ")) {
      return options.display === undefined
        ? { ...failed(""), code: 3 }
        : ok(`${options.display}\n`);
    }
    if (command[0] === "sh" && command[1] === "-c") {
      return script(sandbox, cwd, command[2] ?? "", limit);
    }
    return program(sandbox, cwd, command);
  }

  function script(sandbox: FakeSandbox, cwd: string, text: string, limit: number): Outcome {
    if (text.includes(";")) {
      const steps = text.split(";").map((part) => script(sandbox, cwd, part, limit));
      return { ...(steps.at(-1) ?? ok("")), stdout: steps.map((step) => step.stdout).join("") };
    }
    const words = text.trim().split(/\s+/);
    if (words[0] === "exit")
      return { code: Number(words[1] ?? 0), stdout: "", stderr: "", timedOut: false };
    if (words[0] === "echo") return ok(`${words.slice(1).join(" ")}\n`);
    if (words[0] === "sleep") return Number(words[1]) > limit ? { ...ok(""), code: 124 } : ok("");
    return program(sandbox, cwd, words);
  }

  function program(sandbox: FakeSandbox, cwd: string, command: readonly string[]): Outcome {
    const [name, ...args] = command;
    switch (name) {
      case "true":
        return ok("");
      case "pwd":
        return ok(`${cwd}\n`);
      case "env":
        return ok(
          Object.entries(sandbox.env)
            .map(([key, value]) => `${key}=${value}\n`)
            .join(""),
        );
      case "printenv": {
        const value = sandbox.env[args[0] ?? ""];
        return value === undefined ? { ...failed(""), code: 1 } : ok(`${value}\n`);
      }
      case "mkdir":
        return ok("");
      case "df":
        return ok(fakeDiskFree(args.at(-1) ?? "/"));
      case "cat": {
        const path = posix.resolve(cwd, args.filter((arg) => arg !== "--")[0] ?? "");
        if (path === "/proc/meminfo") return ok(fakeMeminfo);
        const content = sandbox.files.get(path);
        return content === undefined
          ? failed(`cat: ${path}: No such file or directory`)
          : ok(content);
      }
      default:
        return { ...failed(`executable file \`${name}\` not found in $PATH`), code: 127 };
    }
  }
}

export const fakeMeminfo =
  "MemTotal:        4028736 kB\nMemFree:          912344 kB\nMemAvailable:    3004736 kB\n";

export function fakeDiskFree(path: string): string {
  return `Filesystem     1024-blocks    Used Available Capacity Mounted on\noverlay           20511312 1048576  19462736       6% ${path === "/home/agent/workspace" ? "/" : path}\n`;
}

const measuredInside = `${fakeDiskFree("/")}${fakeMeminfo}`;

function listing(sandboxes: Map<string, FakeSandbox>): string {
  const rows = [...sandboxes].map(([name, sandbox]) => ({
    name,
    agent: "stead-workshop",
    status: sandbox.status,
  }));
  return `${JSON.stringify(rows, null, 2)}\n`;
}

function policyListing(rules: readonly FakeRule[]): string {
  const listed = rules.map((rule, index) => {
    const [name, value] = (rule.query ?? "").split("=");
    return {
      id: rule.id ?? `global-${index}`,
      scope: rule.scope === "global" ? "global" : `sandbox:${rule.scope}`,
      resource_type: rule.methods.length === 0 ? "network" : "http",
      decision: rule.decision,
      resources: [rule.resource],
      status: "active",
      provenance: { created_via: rule.via ?? "default" },
      ...(rule.methods.length > 0 && {
        methods: rule.methods,
        http_targets: [
          {
            host: rule.resource,
            path: rule.path ?? "/**",
            ...(rule.query !== undefined && { query: [{ name, value_pattern: value }] }),
          },
        ],
      }),
    };
  });
  return `${JSON.stringify({ rules: listed }, null, 2)}\n`;
}

const valued = new Set(["--sandbox", "--method", "--path", "--query", "--protocol"]);

function kitAllowsIn(kitDir: string): string[] {
  try {
    const kit = JSON.parse(readFileSync(join(kitDir, "spec.yaml"), "utf8"));
    return kit?.permissions?.network?.allow ?? [];
  } catch {
    return [];
  }
}

function splitPort(resource: string): [string, number | undefined] {
  const found = /^(.*):(\d+)$/.exec(resource);
  return found === null ? [resource, undefined] : [found[1] ?? "", Number(found[2])];
}

export function hostGlob(pattern: string): RegExp {
  if (pattern === "**" || pattern === "*") return /^.+$/;
  const labels = pattern.toLowerCase().split(".");
  const parts = labels.map((label, index) =>
    label === "**" && index === 0 ? "(?:[^.]+\\.)*" : `${labelGlob(label)}\\.`,
  );
  const joined = parts.join("");
  return new RegExp(`^${joined.slice(0, -2)}$`, "i");
}

export function pathGlob(pattern: string): RegExp {
  let source = "";
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at] ?? "";
    if (pattern.startsWith("/**/", at)) {
      source += "/(?:.*/)?";
      at += 3;
    } else if (pattern.startsWith("/**", at) && at + 3 === pattern.length) {
      source += "(?:/.*)?";
      at += 2;
    } else if (char === "*") source += "[^/]*";
    else if (char === "{") source += "(?:";
    else if (char === "}") source += ")";
    else if (char === "," && depthAt(pattern, at) > 0) source += "|";
    else if (char === "[") {
      const close = pattern.indexOf("]", at);
      const inside = pattern.slice(at + 1, close);
      source += inside.startsWith("!")
        ? `[^/${escapeClass(inside.slice(1))}]`
        : `[${escapeClass(inside)}]`;
      at = close;
    } else source += char.replace(/[.+^$()|\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "i");
}

function labelGlob(label: string): string {
  let source = "";
  for (let at = 0; at < label.length; at += 1) {
    const char = label[at] ?? "";
    if (char === "*") source += "[^.]*";
    else if (char === "?") source += "[^.]";
    else if (char === "[") {
      const close = label.indexOf("]", at);
      const inside = label.slice(at + 1, close);
      source += inside.startsWith("!")
        ? `[^.${escapeClass(inside.slice(1))}]`
        : `[${escapeClass(inside)}]`;
      at = close;
    } else source += char.replace(/[.+^$()|\\-]/g, "\\$&");
  }
  return source;
}

function escapeClass(chars: string): string {
  return chars.replace(/[\\\]^-]/g, "\\$&");
}

function depthAt(pattern: string, index: number): number {
  let depth = 0;
  for (let at = 0; at < index; at += 1) {
    if (pattern[at] === "{") depth += 1;
    if (pattern[at] === "}") depth -= 1;
  }
  return depth;
}

function withoutGlobalFlags(args: readonly string[]): readonly string[] {
  const first = args.findIndex((arg) => !arg.startsWith("--"));
  return first === -1 ? [] : args.slice(first);
}

function valueAfter(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  return index === -1 ? "" : (args[index + 1] ?? "");
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  return args.flatMap((arg, index) => (args[index - 1] === flag ? [arg] : []));
}

function assignment(text: string): [string, string] {
  const equals = text.indexOf("=");
  return [text.slice(0, equals), text.slice(equals + 1)];
}

function notFound(name: string | undefined): Outcome {
  return {
    code: 125,
    stdout: "",
    stderr: `error: sandbox '${name}' not found\n  try: sbx ls\n`,
    timedOut: false,
  };
}

function ok(stdout: string): Outcome {
  return { code: 0, stdout, stderr: "", timedOut: false };
}

function failed(stderr: string): Outcome {
  return { code: 1, stdout: "", stderr, timedOut: false };
}

function canonicalPath(path: string): string {
  const collapsed = path.replace(/\/{2,}/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/$/, "") : collapsed;
}
