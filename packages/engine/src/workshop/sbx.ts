import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { CommandMissingError } from "@keywork/shared";
import { z } from "zod";
import { brokerEgress, brokersNamed, type CredentialBroker } from "./brokers.ts";
import type { DisplayPort } from "./display.ts";
import {
  commandsOf,
  type EgressPlan,
  type EverydayHost,
  type PlannedRule,
  planSbxEgress,
  ruleKey,
} from "./egress.ts";
import { everydayText, withWorkshopKit } from "./kit.ts";
import type { CliRunner, Invocation, Outcome } from "./runner.ts";
import {
  allowedFor,
  compareVersions,
  healthIn,
  imageNamesIn,
  listingIn,
  measurementIn,
  numstatIn,
  pendingApprovalsIn,
  policyRulesIn,
  provisionedAllowsIn,
  refusedConnectionsIn,
  ruleIdsByResource,
  ruleIdsIn,
  type ScopedRule,
  scopedRulesIn,
  versionOf,
} from "./sbx-output.ts";
import { checkSeal, qualifiedLedger, type SelfCheckResult } from "./selfcheck.ts";
import {
  defaultShareLimits,
  folderShare,
  type ShareLimits,
  shareArgs,
  shareOf,
  type WorkspaceShare,
} from "./share.ts";
import type { WorkshopSpec } from "./spec.ts";
import {
  type Command,
  defaultExecTimeoutMs,
  deferredSnapshots,
  type Exit,
  type FileSystemPort,
  type MeasuredResources,
  missingFile,
  notRunning,
  type RaiseStage,
  type ReachApplied,
  type RefusalFacts,
  type Workshop,
  type WorkshopHealth,
  WorkshopRefusal,
  type WorkshopSubstrate,
  workshopId,
} from "./substrate.ts";

export const qualifiedSbxVersion = "0.54.1";

export const qualifiedTemplate =
  "docker/sandbox-templates@sha256:da4458d89a5f739df50a2a334c08a3d15f15e11f0024bf47b37c88ad348a4644";

export { workshopKitDir } from "./kit.ts";

export const remakeKitFolder = "again";

export const sandboxWorkdir = "/home/agent/workspace";

export const displayCommand = ["/home/agent/.local/bin/stead-display", "snapshot"] as const;

export const sbxTimeouts = {
  command: 60_000,
  create: 15 * 60_000,
  wake: 120_000,
  execGrace: 15_000,
} as const;

export interface SbxSubstrateOptions {
  readonly run: CliRunner;
  readonly stateDir: string;
  readonly kitDir?: string;
  readonly brokers?: readonly CredentialBroker[];
  readonly pause?: (ms: number) => Promise<void>;
  readonly newId?: (creature: string) => string;
  readonly newPlaceholder?: () => string;
  readonly now?: () => Date;
  readonly settleAttempts?: number;
  readonly secretService?: boolean;
  readonly shareLimits?: ShareLimits;
  readonly noticed?: (workshop: Workshop, words: string) => void;
}

export class SbxCommandFailed extends Error {
  readonly facts: RefusalFacts;

  constructor(
    readonly args: readonly string[],
    readonly outcome: Outcome,
  ) {
    super(`sbx ${verbOf(args)} failed (${outcome.code}): ${saidBy(outcome)}`);
    this.name = "SbxCommandFailed";
    this.facts = { code: "sbx-failed", command: verbOf(args) };
  }
}

export function sbxSubstrate(options: SbxSubstrateOptions): WorkshopSubstrate {
  const sbx = sbxCli(options.run);
  const brokers = options.brokers ?? [];
  const pause = options.pause ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const newId = options.newId ?? workshopId;
  const newPlaceholder = options.newPlaceholder ?? placeholderValue;
  const now = options.now ?? (() => new Date());
  const settleAttempts = options.settleAttempts ?? 30;
  const secretService = options.secretService ?? hasSecretService(process.platform, process.env);
  const intent = keeperIntent(options.stateDir);
  const ownRules = rulesLedger(options.stateDir);
  const measures = measuresLedger(options.stateDir);
  const shareLimits = options.shareLimits ?? defaultShareLimits(options.stateDir);
  let everyday: Promise<EverydayHost[]> | undefined;
  const everydayHosts = (): Promise<EverydayHost[]> => {
    everyday ??= everydayIn(options.kitDir);
    return everyday;
  };
  let qualification: Promise<void> | undefined;
  const qualified = (progress?: (stage: RaiseStage) => void): Promise<void> => {
    const check = async (): Promise<SelfCheckResult> => {
      progress?.("qualifying");
      const template = qualifiedTemplate;
      return withWorkshopKit(options.kitDir, async (kitDir) =>
        checkSeal(sbx.run, { kitDir, template, kitHosts: await kitAllowances(kitDir) }),
      );
    };
    qualification ??= qualify(sbx, options.stateDir, check).catch((cause: unknown) => {
      qualification = undefined;
      throw cause;
    });
    return qualification;
  };
  const versionReady = (): Promise<void> => qualify(sbx, options.stateDir, undefined);
  const healthOf = async (workshop: Workshop): Promise<WorkshopHealth> => {
    const health = healthIn((await sbx.must(["ls", "--json"])).stdout, workshop.handle);
    return health === "resting" && (await intent.stopped(workshop)) ? "down" : health;
  };
  const settled = async (workshop: Workshop): Promise<WorkshopHealth> => {
    for (let attempt = 1; ; attempt += 1) {
      const health = await healthOf(workshop);
      if (health !== "starting" || attempt >= settleAttempts) return health;
      await pause(1_000);
    }
  };
  const sealing = async (workshop: Workshop): Promise<Sealing> => {
    const [closed, approvals, listed] = await Promise.all([
      sbx.run({ args: insideArgs(workshop, sealAndMeasure), timeoutMs: sbxTimeouts.wake }),
      sbx.run({ args: ["policy", "approval", "ls", "--json"] }),
      sbx.run({ args: ["policy", "ls", workshop.handle, "--json"] }),
    ]);
    for (const words of await foreignRulesRemoved(sbx, workshop, ownRules, approvals, listed)) {
      options.noticed?.(workshop, words);
    }
    return { closed, measured: closed.code === 0 ? measurementOf(closed.stdout, now) : undefined };
  };
  const wake = async (workshop: Workshop): Promise<WorkshopHealth> => {
    const woken = await sealing(workshop);
    if (woken.closed.code === 0) {
      await measures.keep(workshop, woken.measured);
      return "up";
    }
    const health = await settled(workshop);
    if (health === "down") throw new SbxCommandFailed(woken.closed.args, woken.closed);
    if (health === "up") await measures.keep(workshop, await resealed(workshop));
    return health;
  };
  const resealed = async (workshop: Workshop): Promise<Measurement | undefined> => {
    const { closed, measured } = await sealing(workshop);
    if (closed.code !== 0) {
      throw new WorkshopRefusal(
        "unhealthy",
        `the keeper's SSH agent could not be closed inside workshop ${workshop.id}, so it is not called sealed`,
        { code: "agent-open" },
      );
    }
    return measured;
  };
  const measuredInside = async (workshop: Workshop): Promise<Measurement | undefined> => {
    const measured = await sbx.run({
      args: insideArgs(workshop, ["sh", "-c", measureScript]),
      timeoutMs: sbxTimeouts.wake,
    });
    const measurement = measured.code === 0 ? measurementOf(measured.stdout, now) : undefined;
    await measures.keep(workshop, measurement);
    return measurement;
  };
  const lastWritesMeasured = async (workshop: Workshop): Promise<Measurement | undefined> => {
    try {
      const health = await healthOf(workshop);
      if (health === "up") return await measuredInside(workshop);
      if (health === "resting") await wake(workshop);
    } catch {}
    return (await measures.read(workshop))?.measured;
  };
  const recovered = async (workshop: Workshop, health: WorkshopHealth): Promise<WorkshopHealth> => {
    let now = health;
    for (const recovery of recoveriesFor(workshop)) {
      if (now !== "unresponsive") break;
      await sbx.must(recovery);
      now = await wake(workshop);
    }
    return now;
  };
  const readied = async (workshop: Workshop): Promise<void> => {
    const health = await healthOf(workshop);
    if (health === "up") return;
    if (health !== "resting" && health !== "unresponsive") throw notRunning(workshop);
    const woken = await recovered(workshop, health === "resting" ? await wake(workshop) : health);
    if (woken !== "up") throw unanswering(workshop, woken);
  };
  const rest = async (workshop: Workshop): Promise<void> => {
    await sbx.must(["stop", workshop.handle]);
    await intent.stop(workshop);
  };
  const handedFor = (spec: WorkshopSpec): Handed[] =>
    brokersNamed(brokers, spec.brokers).map((broker) => ({
      broker,
      placeholder: newPlaceholder(),
    }));
  const egressPlanFor = async (
    workshop: Workshop,
    spec: WorkshopSpec,
    kitAllows: readonly string[],
    listed?: string,
  ): Promise<EgressPlan> => {
    const policy = listed ?? (await globalPolicy(sbx));
    const plan = planSbxEgress(
      workshop.handle,
      {
        rules: [...spec.egress, ...brokerEgress(brokersNamed(brokers, spec.brokers))],
        everyday: await everydayHosts(),
        answers: workshop.reach,
      },
      [...allowedFor(policyRulesIn(policy), ""), ...kitAllows],
    );
    if (plan.conflicts.length > 0) {
      throw new WorkshopRefusal("conflict", plan.conflicts.join("; "), {
        code: "egress-conflict",
        conflicts: plan.conflicting,
      });
    }
    return plan;
  };
  const sealedAfterMaking = async (
    workshop: Workshop,
    handed: readonly Handed[],
    plan: EgressPlan,
  ): Promise<Measurement | undefined> => {
    for (const hand of handed) await handOver(sbx, workshop, hand);
    const written = await rulesWritten(sbx, workshop.handle, [...plan.rules, agentForwardDenied]);
    await ownRules.write(workshop, written.ids);
    if (written.failure !== undefined) throw written.failure;
    return resealed(workshop);
  };
  const ownedIn = async (workshop: Workshop, listed: string) => {
    const own = (await ownRules.read(workshop)) ?? new Set<string>();
    return {
      provisioned: provisionedAllowsIn(listed, workshop.handle),
      owned: scopedRulesIn(listed, workshop.handle).filter((rule) => own.has(rule.id)),
    };
  };

  return {
    kind: "sbx",
    create: (spec, place, progress) =>
      withWorkshopKit(options.kitDir, async (kitDir) => {
        await qualified(progress);
        const handed = handedFor(spec);
        const share = place === undefined ? undefined : shareOf(place.workspace, shareLimits);
        const workshop = sbxWorkshop(
          newId(spec.creature),
          spec,
          handed.map(({ broker }) => broker.name),
          secretService,
          share,
        );
        const plan = await egressPlanFor(workshop, spec, await kitAllowances(kitDir));
        const template = spec.template ?? qualifiedTemplate;
        progress?.((await templateHeld(sbx, template)) ? "building" : "downloading");
        await sbx.must(createArgs(workshop, spec, kitDir, handed, sharedArgsOf(workshop)), {
          env: diskSizes(spec),
          timeoutMs: sbxTimeouts.create,
        });
        progress?.("sealing");
        await removedUnlessSealed(sbx, workshop, async () => {
          await measures.keep(workshop, await sealedAfterMaking(workshop, handed, plan));
          await rest(workshop);
        });
        return workshop;
      }),
    share: (workshop, spec, folders) =>
      withWorkshopKit(options.kitDir, async (kitDir) => {
        await qualified();
        const handed = handedFor(spec);
        const remade = remadeWorkshop(workshop, folders);
        const plan = await egressPlanFor(remade, spec, []);
        const before = await lastWritesMeasured(workshop);
        const carried = (await measures.read(workshop))?.carriedBytes ?? 0;
        await sbx.must(["stop", workshop.handle]);
        await sbx.must(["template", "save", workshop.handle, remade.template ?? ""], {
          timeoutMs: sbxTimeouts.create,
        });
        const madeAgain = await sbx.run({
          args: remakeArgs(
            remade,
            spec,
            join(kitDir, remakeKitFolder),
            handed,
            sharedArgsOf(remade),
          ),
          env: diskSizes(spec),
          timeoutMs: sbxTimeouts.create,
        });
        if (madeAgain.code !== 0) {
          await sbx.run({ args: ["template", "rm", remade.template ?? "", "--force"] });
          throw new SbxCommandFailed(madeAgain.args, madeAgain);
        }
        const baseline = await removedUnlessSealed(sbx, remade, () =>
          sealedAfterMaking(remade, handed, plan),
        );
        await sbx.must(["stop", remade.handle]);
        await Promise.all([
          sbx.run({ args: ["rm", "--force", workshop.handle] }),
          workshop.template === undefined
            ? undefined
            : sbx.run({ args: ["template", "rm", workshop.template, "--force"] }),
        ]);
        const written = (before?.disk.usedBytes ?? 0) - (baseline?.disk.usedBytes ?? 0);
        await measures.keep(remade, baseline, carried + Math.max(0, written));
        return remade;
      }),
    reach: async (workshop, spec): Promise<ReachApplied> => {
      const listed = await rulesListed(sbx, workshop);
      const before = await ownedIn(workshop, listed);
      const plan = await egressPlanFor(workshop, spec, before.provisioned, listed);
      const desired = [...plan.rules, agentForwardDenied];
      const wantedKeys = new Set(desired.map(ruleKey));
      const kept = before.owned.filter((rule) => wantedKeys.has(ownedKey(rule)));
      const keptKeys = new Set(kept.map(ownedKey));
      const stale = before.owned.filter((rule) => !kept.includes(rule));
      await Promise.all(stale.map((rule) => sbx.run({ args: ruleRemoval(workshop, rule.id) })));
      const missing = desired.filter((rule) => !keptKeys.has(ruleKey(rule)));
      const written = await rulesWritten(sbx, workshop.handle, missing);
      await ownRules.write(workshop, [...kept.map((rule) => rule.id), ...written.ids]);
      if (written.failure !== undefined) throw written.failure;
      const rules =
        written.byResource === undefined
          ? idsByResource((await ownedIn(workshop, await rulesListed(sbx, workshop))).owned)
          : mergedIds(idsByResource(kept), written.byResource);
      return { readable: plan.readable, rules, changed: missing.length + stale.length };
    },
    awake: async (workshop) => {
      if (await intent.stopped(workshop)) return;
      const health = await healthOf(workshop);
      if (health === "resting") await wake(workshop);
      if (health === "up") await measuredInside(workshop);
    },
    filesMark: async (workshop) => {
      await readied(workshop);
      const marked = await sbx.run({
        args: insideArgs(workshop, ["sh", "-c", markTree, "workshop", workshop.workdir]),
      });
      const tree = marked.stdout.trim();
      return marked.code === 0 && /^[0-9a-f]{40,64}$/.test(tree) ? tree : undefined;
    },
    filesChangedSince: async (workshop, mark) => {
      await readied(workshop);
      const changed = await sbx.run({
        args: insideArgs(workshop, ["sh", "-c", changedTree, "workshop", workshop.workdir, mark]),
      });
      return changed.code === 0 ? numstatIn(changed.stdout) : [];
    },
    start: async (workshop) => {
      await qualified();
      await intent.start(workshop);
      const health = await recovered(workshop, await wake(workshop));
      if (health !== "up") throw unanswering(workshop, health);
    },
    stop: rest,
    snapshot: async () => {
      throw deferredSnapshots("sbx");
    },
    fork: async () => {
      throw deferredSnapshots("sbx");
    },
    exec: async (workshop, command) => {
      await readied(workshop);
      const limitMs = command.timeoutMs ?? defaultExecTimeoutMs;
      return exitOf(
        await sbx.run({
          args: execArgs(workshop, command, limitMs),
          timeoutMs: limitMs + sbxTimeouts.execGrace,
        }),
      );
    },
    files: (workshop) => sandboxFiles(sbx, workshop, () => readied(workshop)),
    display: (workshop) =>
      sandboxDisplay(sbx, workshop, now, async () => {
        const health = await healthOf(workshop);
        if (health !== "resting") return health;
        return wake(workshop);
      }),
    health: healthOf,
    remove: async (workshop, keepDisk) => {
      if (keepDisk) return rest(workshop);
      await sbx.must(["rm", "--force", workshop.handle]);
      if (workshop.template !== undefined) {
        await sbx.run({ args: ["template", "rm", workshop.template, "--force"] });
      }
    },
    availability: async () => {
      try {
        await versionReady();
        await globalPolicy(sbx);
        return { supported: true, version: qualifiedSbxVersion };
      } catch (cause) {
        return { supported: false, reason: unavailableBecause(cause), facts: factsOf(cause) };
      }
    },
    resources: async (workshop, health) => measuredAsOf(await measures.read(workshop), health),
    refusedConnections: async (workshop) => {
      const log = await sbx.run({ args: ["policy", "log", workshop.handle, "--json"] });
      return log.code === 0 ? refusedConnectionsIn(log.stdout) : [];
    },
  };
}

export const sbxMissing = `the sbx CLI is not installed on this node; on Windows enable the Windows Hypervisor Platform first, then install sbx ${qualifiedSbxVersion}`;

export const uninitializedPolicy =
  "sbx had no network policy on this machine and would not take deny-all; choose it once with: sbx policy init deny-all";

export const restsWhenIdle =
  "the microVM rests about 30 seconds after its last command and wakes for the next one; nothing left running inside survives a rest";

export function refusingReset(run: CliRunner): CliRunner {
  return async (invocation) => {
    if (verbOf(invocation.args) === "reset") {
      throw new WorkshopRefusal(
        "unavailable",
        "sbx reset deletes every sandbox and is never scripted (RUN-010)",
      );
    }
    return run(invocation);
  };
}

const kitNetwork = z.object({
  permissions: z.object({ network: z.object({ allow: z.array(z.string()) }) }),
});

export async function kitAllowances(kitDir: string): Promise<string[]> {
  const kit: unknown = JSON.parse(await readFile(join(kitDir, "spec.yaml"), "utf8"));
  return kitNetwork.parse(kit).permissions.network.allow;
}

export function hasSecretService(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  return platform !== "linux" || (env.DBUS_SESSION_BUS_ADDRESS ?? "") !== "";
}

const timeoutExitCode = 124;

const unknownSize = { usedBytes: null, sizeBytes: null };

const unknownMemory = { usedBytes: null, totalBytes: null };

export const neverMeasured =
  "not measured yet: disk and memory are read inside the microVM when it wakes and while a turn runs";

export const memoryAtRest =
  "the microVM is resting, so nothing in it uses memory; its disk is as last measured";

export const memoryWhenDown =
  "the microVM is not running, so nothing in it uses memory; its disk is as last measured";

function measuredAsOf(kept: KeptMeasure | undefined, health: WorkshopHealth): MeasuredResources {
  const measured = kept?.measured;
  if (measured === undefined) {
    return { disk: unknownSize, memory: unknownMemory, at: null, unmeasured: [neverMeasured] };
  }
  const disk = {
    usedBytes: measured.disk.usedBytes + (kept?.carriedBytes ?? 0),
    sizeBytes: measured.disk.sizeBytes,
  };
  if (health === "up") return { disk, memory: measured.memory, at: measured.at, unmeasured: [] };
  const why = health === "resting" ? memoryAtRest : memoryWhenDown;
  return { disk, memory: unknownMemory, at: measured.at, unmeasured: [why] };
}

export interface Measurement {
  readonly at: string;
  readonly disk: { readonly usedBytes: number; readonly sizeBytes: number };
  readonly memory: { readonly usedBytes: number; readonly totalBytes: number };
}

interface KeptMeasure {
  readonly measured?: Measurement | undefined;
  readonly carriedBytes: number;
}

interface MeasuresLedger {
  read(workshop: Workshop): Promise<KeptMeasure | undefined>;
  keep(workshop: Workshop, measured: Measurement | undefined, carriedBytes?: number): Promise<void>;
}

const measureRecord = z.object({
  sandbox: z.string(),
  measured: z
    .object({
      at: z.string(),
      disk: z.object({ usedBytes: z.number(), sizeBytes: z.number() }),
      memory: z.object({ usedBytes: z.number(), totalBytes: z.number() }),
    })
    .optional(),
  carriedBytes: z.number().default(0),
});

function measuresLedger(stateDir: string): MeasuresLedger {
  const file = (workshop: Workshop): string =>
    join(stateDir, "workshops", workshop.id, "sbx-measured.json");
  const read = async (workshop: Workshop): Promise<KeptMeasure | undefined> => {
    const text = await readFile(file(workshop), "utf8").catch(() => undefined);
    const record = text === undefined ? undefined : measureRecord.safeParse(JSON.parse(text));
    if (record === undefined || !record.success || record.data.sandbox !== workshop.handle) {
      return undefined;
    }
    return record.data;
  };
  return {
    read,
    keep: async (workshop, measured, carriedBytes) => {
      if (measured === undefined && carriedBytes === undefined) return;
      const kept = await read(workshop);
      const record = {
        sandbox: workshop.handle,
        measured: measured ?? kept?.measured,
        carriedBytes: carriedBytes ?? kept?.carriedBytes ?? 0,
      };
      await mkdir(join(stateDir, "workshops", workshop.id), { recursive: true });
      await writeFile(file(workshop), `${JSON.stringify(record, null, 2)}\n`, "utf8");
    },
  };
}

function measurementOf(output: string, now: () => Date): Measurement | undefined {
  try {
    return { at: now().toISOString(), ...measurementIn(output) };
  } catch {
    return undefined;
  }
}

function unavailableBecause(cause: unknown): string {
  if (cause instanceof CommandMissingError) return sbxMissing;
  return cause instanceof Error ? cause.message : String(cause);
}

function factsOf(cause: unknown): RefusalFacts {
  if (cause instanceof CommandMissingError) return { code: "sbx-missing" };
  if (cause instanceof WorkshopRefusal && cause.facts !== undefined) return cause.facts;
  if (cause instanceof SbxCommandFailed) return cause.facts;
  return { code: "sbx-failed" };
}

function insideArgs(workshop: Workshop, argv: readonly string[]): string[] {
  return ["exec", workshop.handle, "--", ...argv];
}

interface SbxCli {
  run(invocation: Invocation): Promise<Outcome & { readonly args: readonly string[] }>;
  must(args: readonly string[], extra?: Omit<Invocation, "args">): Promise<Outcome>;
}

function sbxCli(run: CliRunner): SbxCli {
  const guarded = refusingReset(run);
  const timed = (invocation: Invocation): Invocation => ({
    timeoutMs: sbxTimeouts.command,
    ...invocation,
  });
  return {
    run: async (invocation) => ({ ...(await guarded(timed(invocation))), args: invocation.args }),
    must: async (args, extra = {}) => {
      const outcome = await guarded(timed({ ...extra, args }));
      if (outcome.code !== 0) throw new SbxCommandFailed(args, outcome);
      return outcome;
    },
  };
}

async function qualify(
  sbx: SbxCli,
  stateDir: string,
  check: (() => Promise<SelfCheckResult>) | undefined,
): Promise<void> {
  const installed = versionOf((await sbx.must(["version"])).stdout);
  const ledger = join(stateDir, "sbx-version");
  const highest = await readFile(ledger, "utf8").then(
    (text) => text.trim(),
    () => undefined,
  );
  if (highest !== undefined && compareVersions(installed, highest) < 0) {
    throw new WorkshopRefusal(
      "unavailable",
      `sbx ${installed} is older than ${highest}, which already upgraded its database; downgrades are blocked (RUN-010)`,
      { code: "sbx-downgrade", installed, highest, qualified: qualifiedSbxVersion },
    );
  }
  if (compareVersions(installed, qualifiedSbxVersion) < 0) {
    throw new WorkshopRefusal(
      "unavailable",
      `sbx ${installed} is older than ${qualifiedSbxVersion}, the version this engine was released against; update sbx`,
      { code: "sbx-unqualified", installed, qualified: qualifiedSbxVersion },
    );
  }
  if (installed !== qualifiedSbxVersion) await checkedHere(installed, stateDir, check);
  await mkdir(stateDir, { recursive: true });
  await writeFile(ledger, installed, "utf8");
}

async function checkedHere(
  installed: string,
  stateDir: string,
  check: (() => Promise<SelfCheckResult>) | undefined,
): Promise<void> {
  const ledger = qualifiedLedger(stateDir);
  if ((await ledger.read(installed))?.passed === true) return;
  if (check === undefined) return;
  const result = await check();
  if (!result.passed) {
    throw new WorkshopRefusal(
      "unavailable",
      `sbx ${installed} is newer than ${qualifiedSbxVersion} and failed this machine's check of the seal (${result.check}); no sealed workshop runs on it until it passes`,
      {
        code: "sbx-selfcheck-failed",
        installed,
        qualified: qualifiedSbxVersion,
        check: result.check,
      },
    );
  }
  await mkdir(stateDir, { recursive: true });
  await ledger.write(installed, result);
}

async function globalPolicy(sbx: SbxCli): Promise<string> {
  const listed = await sbx.run({ args: ["policy", "ls", "--json"] });
  if (listed.code === 0) return listed.stdout;
  if (!/not been initialized/i.test(listed.stderr)) throw new SbxCommandFailed(listed.args, listed);
  const chosen = await sbx.run({ args: ["policy", "init", "deny-all"] });
  if (chosen.code !== 0) {
    throw new WorkshopRefusal("unavailable", uninitializedPolicy, { code: "sbx-policy-unset" });
  }
  const relisted = await sbx.run({ args: ["policy", "ls", "--json"] });
  if (relisted.code !== 0) throw new SbxCommandFailed(relisted.args, relisted);
  return relisted.stdout;
}

async function templateHeld(sbx: SbxCli, template: string): Promise<boolean> {
  const usage = await sbx.run({ args: ["df", "--json"] });
  try {
    return usage.code === 0 && imageNamesIn(usage.stdout).some((name) => name.endsWith(template));
  } catch {
    return false;
  }
}

function sbxWorkshop(
  id: string,
  spec: WorkshopSpec,
  brokers: readonly string[],
  secretService: boolean,
  share: WorkspaceShare | undefined,
): Workshop {
  return {
    id,
    creature: spec.creature,
    substrate: "sbx",
    handle: sandboxName(id),
    workdir: share?.kind === "shared" ? share.inside : sandboxWorkdir,
    ...(share?.kind === "refused" && { unshared: { code: share.code, words: share.words } }),
    shares: share?.kind === "shared" ? [share.host] : [],
    brokers,
    limitations: [
      restsWhenIdle,
      ...(share === undefined ? [] : [shareLimitation(share)]),
      ...(brokers.length > 0 && !secretService ? [plainSecretFile] : []),
    ],
  };
}

function remadeWorkshop(workshop: Workshop, folders: readonly string[]): Workshop {
  const generation = generationOf(workshop) + 1;
  const added = folders
    .filter((folder) => folder !== workshop.workspace)
    .map((folder) => folderShare(folder));
  return {
    ...workshop,
    handle: `${sandboxName(workshop.id)}-${generation}`,
    template: `${sandboxName(workshop.id)}:${generation}`,
    shares: folders,
    limitations: [
      ...workshop.limitations.filter((line) => !line.startsWith(alsoSharedOpening)),
      ...added.map(folderLimitation),
    ],
  };
}

function generationOf(workshop: Workshop): number {
  const found = /:(\d+)$/.exec(workshop.template ?? "");
  return found === null ? 0 : Number(found[1]);
}

function sharedArgsOf(workshop: Workshop): string[] {
  return (workshop.shares ?? []).flatMap((folder) => shareArgs(folderShare(folder)));
}

function shareLimitation(share: WorkspaceShare): string {
  if (share.kind === "refused")
    return `the workspace is not shared: ${share.words}; the workshop starts empty`;
  const kept = share.masked.length === 0 ? "" : `; ${share.masked.join(", ")} stay read-only to it`;
  return `the workspace ${share.host} is shared in place: the creature can change or delete anything in it and read every file in it, .env files included${kept}`;
}

const alsoSharedOpening = "a project folder ";

function folderLimitation(share: Extract<WorkspaceShare, { kind: "shared" }>): string {
  const kept = share.masked.length === 0 ? "" : `; ${share.masked.join(", ")} stay read-only to it`;
  return `${alsoSharedOpening}${share.host} is shared in place for its project threads: the creature can change or delete anything in it and read every file in it, .env files included${kept}`;
}

const plainSecretFile =
  "no Secret Service on this host, so sbx keeps brokered credentials in a user-readable file (RUN-009)";

function sandboxName(id: string): string {
  return `stead-${id}`;
}

function placeholderValue(): string {
  return `sbx-cs-stead-${randomBytes(9).toString("hex")}`;
}

function recoveriesFor(workshop: Workshop): string[][] {
  return [["stop", workshop.handle]];
}

function unanswering(workshop: Workshop, health: WorkshopHealth): WorkshopRefusal {
  const after =
    health === "unresponsive"
      ? "runs but does not answer, even after it was stopped and woken once"
      : `is ${health} after it was woken`;
  return new WorkshopRefusal("unhealthy", `workshop ${workshop.id} ${after}`, {
    code: "unhealthy",
    health,
  });
}

async function removedUnlessSealed<Sealed>(
  sbx: SbxCli,
  workshop: Workshop,
  seal: () => Promise<Sealed>,
): Promise<Sealed> {
  try {
    return await seal();
  } catch (cause) {
    await sbx.run({ args: ["rm", "--force", workshop.handle] });
    throw cause;
  }
}

interface Handed {
  readonly broker: CredentialBroker;
  readonly placeholder: string;
}

function createArgs(
  workshop: Workshop,
  spec: WorkshopSpec,
  kitDir: string,
  handed: readonly Handed[],
  shared: readonly string[],
): string[] {
  return madeArgs(
    workshop,
    spec,
    "missing",
    spec.template ?? qualifiedTemplate,
    kitDir,
    handed,
    shared,
  );
}

function remakeArgs(
  workshop: Workshop,
  spec: WorkshopSpec,
  kitDir: string,
  handed: readonly Handed[],
  shared: readonly string[],
): string[] {
  return madeArgs(workshop, spec, "never", workshop.template ?? "", kitDir, handed, shared);
}

function madeArgs(
  workshop: Workshop,
  spec: WorkshopSpec,
  pull: "missing" | "never",
  image: string,
  kitDir: string,
  handed: readonly Handed[],
  shared: readonly string[],
): string[] {
  return [
    "--no-input",
    "create",
    "--name",
    workshop.handle,
    "--skills=off",
    "--pull",
    pull,
    "--no-progress",
    "--cpus",
    String(spec.cpus),
    "--memory",
    spec.memory,
    ...handed.flatMap(({ broker, placeholder }) => ["-e", `${broker.env}=${placeholder}`]),
    "--kit-arg",
    `image=${image}`,
    kitDir,
    ...shared,
  ];
}

function diskSizes(spec: WorkshopSpec): Record<string, string> {
  return {
    DOCKER_SANDBOXES_ROOT_SIZE: `${spec.disks.rootGb}g`,
    DOCKER_SANDBOXES_DOCKER_SIZE: `${spec.disks.dockerGb}g`,
  };
}

async function handOver(sbx: SbxCli, workshop: Workshop, { broker, placeholder }: Handed) {
  const secret = await broker.reveal();
  if (secret === undefined) {
    throw new WorkshopRefusal("unavailable", `the node holds no ${broker.name} credential`, {
      code: "broker-missing",
      broker: broker.name,
    });
  }
  await sbx.must(
    [
      "secret",
      "set-custom",
      "--sandbox",
      workshop.handle,
      ...broker.hosts.flatMap((host) => ["--host", host]),
      "--env",
      broker.env,
      "--placeholder",
      placeholder,
      "--value-stdin",
    ],
    { input: secret },
  );
}

const enterWorkdir = 'mkdir -p -- "$1" && cd -- "$1" || exit 125; shift; exec "$@"';

const writeFromStdin = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';

const turnTally = [
  'd=/home/agent/.stead/turns.git; mkdir -p -- "$1" && cd -- "$1" || exit 125',
  '[ -d "$d" ] || git init -q --bare "$d" || exit 125',
  'mkdir -p "$d/info" && printf \'node_modules/\\n\' > "$d/info/exclude"',
  'export GIT_DIR="$d" GIT_WORK_TREE="$1"',
  "git add -A . >/dev/null 2>&1",
  "tree=$(git write-tree) || exit 125",
].join("\n");

const markTree = `${turnTally}\necho "$tree"`;

const changedTree = `${turnTally}\ngit diff-tree -r --numstat "$2" "$tree"`;

const closeAgent =
  "pkill -f 'UNIX-LISTEN:/run/[s]sh-agent' ; rm -f /run/ssh-agent.sock; test ! -e /run/ssh-agent.sock";

export const measureScript = "df -Pk / && cat /proc/meminfo";

const sealAndMeasure = [
  "sudo",
  "-n",
  "sh",
  "-c",
  `${closeAgent}; sealed=$?; ${measureScript}; exit $sealed`,
] as const;

interface Sealing {
  readonly closed: Outcome & { readonly args: readonly string[] };
  readonly measured: Measurement | undefined;
}

interface RulesWritten {
  readonly ids: readonly string[];
  readonly byResource: Record<string, string[]> | undefined;
  readonly failure: Error | undefined;
}

async function rulesWritten(
  sbx: SbxCli,
  sandbox: string,
  rules: readonly PlannedRule[],
): Promise<RulesWritten> {
  const commands = commandsOf(sandbox, rules);
  const outcomes = await Promise.allSettled(commands.map((command) => sbx.must(command)));
  const ids: string[] = [];
  let byResource: Record<string, string[]> | undefined = {};
  let failure: Error | undefined;
  outcomes.forEach((outcome, index) => {
    if (outcome.status === "rejected") {
      failure ??=
        outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason));
      return;
    }
    ids.push(...ruleIdsIn(outcome.value.stdout));
    const mapped = ruleIdsByResource(commands[index] ?? [], outcome.value.stdout);
    byResource =
      mapped === undefined || byResource === undefined ? undefined : mergedIds(byResource, mapped);
  });
  return { ids, byResource, failure };
}

function mergedIds(
  left: Readonly<Record<string, readonly string[]>>,
  right: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  for (const source of [left, right]) {
    for (const [resource, ids] of Object.entries(source)) {
      merged[resource] = [...(merged[resource] ?? []), ...ids];
    }
  }
  return merged;
}

function idsByResource(rules: readonly ScopedRule[]): Record<string, string[]> {
  const byResource: Record<string, string[]> = {};
  for (const rule of rules) {
    for (const resource of rule.resources) {
      byResource[resource] = [...(byResource[resource] ?? []), rule.id];
    }
  }
  return byResource;
}

async function rulesListed(sbx: SbxCli, workshop: Workshop): Promise<string> {
  return (await sbx.must(["policy", "ls", workshop.handle, "--json"])).stdout;
}

function ruleRemoval(workshop: Workshop, id: string): string[] {
  return ["policy", "rm", "network", "--sandbox", workshop.handle, "--id", id, "--force"];
}

export const agentForwardPath = "gateway.docker.internal:3129";

const agentForwardDenied: PlannedRule = { decision: "deny", resource: agentForwardPath };

function ownedKey(rule: ScopedRule): string {
  const listed = rule.methods.length > 0 ? rule.methods : undefined;
  const methods = listed ?? (rule.path === undefined ? undefined : ["ANY"]);
  return ruleKey({
    decision: rule.decision === "allow" ? "allow" : "deny",
    resource: rule.resources.join(","),
    ...(methods !== undefined && { methods }),
    ...(rule.path !== undefined && { path: rule.path }),
    ...(rule.query !== undefined && { query: rule.query }),
  });
}

const everydayFile = z.object({
  hosts: z.array(z.object({ host: z.string(), for: z.string() })),
});

export async function everydayIn(kitDir?: string): Promise<EverydayHost[]> {
  const text = await everydayText(kitDir);
  if (text === undefined) return [];
  return everydayFile.parse(JSON.parse(text)).hosts;
}

async function foreignRulesRemoved(
  sbx: SbxCli,
  workshop: Workshop,
  ledger: RulesLedger,
  pending: Outcome,
  listed: Outcome,
): Promise<string[]> {
  const sandbox = workshop.handle;
  const dismissed = pendingApprovalsIn(pending.stdout, sandbox).map((approval) =>
    sbx.run({ args: ["policy", "approval", "respond", approval, "--option", "dismiss"] }),
  );
  if (listed.code !== 0) {
    await Promise.all(dismissed);
    return [];
  }
  const scoped = scopedRulesIn(listed.stdout, sandbox);
  const own = await ledger.read(workshop);
  if (own === undefined) {
    await Promise.all(dismissed);
    await ledger.write(
      workshop,
      scoped.map((rule) => rule.id),
    );
    return [adoptedRules(scoped.length)];
  }
  const foreign = scoped.filter((each) => !own.has(each.id) && each.via !== "provisioned");
  const [gone] = await Promise.all([
    Promise.all(foreign.map((rule) => sbx.run({ args: ruleRemoval(workshop, rule.id) }))),
    Promise.all(dismissed),
  ]);
  return foreign.filter((_, index) => gone[index]?.code === 0).map(foreignRuleRemoved);
}

function foreignRuleRemoved(rule: ScopedRule): string {
  const how =
    rule.via === "approval" ? "through an sbx approval outside Stead's gate" : "outside Stead";
  const methods = rule.methods.length === 0 ? "" : ` (${rule.methods.join(", ")})`;
  return `removed a rule Stead did not write: ${rule.decision} ${rule.resources.join(", ")}${methods}, added ${how}`;
}

function adoptedRules(count: number): string {
  return `found ${count} rules on this workshop and no record of which Stead wrote, so it took them as its own; from now on any other rule is removed when it wakes`;
}

interface RulesLedger {
  read(workshop: Workshop): Promise<ReadonlySet<string> | undefined>;
  write(workshop: Workshop, ids: readonly string[]): Promise<void>;
}

const rulesRecord = z.object({ sandbox: z.string(), ids: z.array(z.string()) });

function rulesLedger(stateDir: string): RulesLedger {
  const file = (workshop: Workshop): string =>
    join(stateDir, "workshops", workshop.id, "sbx-rules.json");
  return {
    read: async (workshop) => {
      const text = await readFile(file(workshop), "utf8").catch(() => undefined);
      const record = text === undefined ? undefined : rulesRecord.safeParse(JSON.parse(text));
      if (record === undefined || !record.success || record.data.sandbox !== workshop.handle) {
        return undefined;
      }
      return new Set(record.data.ids);
    },
    write: async (workshop, ids) => {
      await mkdir(join(stateDir, "workshops", workshop.id), { recursive: true });
      const record = { sandbox: workshop.handle, ids: [...new Set(ids)] };
      await writeFile(file(workshop), `${JSON.stringify(record, null, 2)}\n`, "utf8");
    },
  };
}

const listingScript = [
  "import json, os, sys",
  "p = sys.argv[1]",
  "def kind(e): return 'directory' if e.is_dir(follow_symlinks=False) else 'file' if e.is_file(follow_symlinks=False) else 'other'",
  "if not os.path.isdir(p): print(json.dumps({'kind': 'file', 'path': p, 'sizeBytes': os.stat(p).st_size})); sys.exit(0)",
  "entries = [{'name': e.name, 'kind': kind(e), 'sizeBytes': e.stat(follow_symlinks=False).st_size} for e in sorted(os.scandir(p), key=lambda e: e.name)]",
  "print(json.dumps({'kind': 'directory', 'path': p, 'entries': entries}))",
].join("\n");

function execArgs(workshop: Workshop, command: Command, limitMs: number): string[] {
  const argv = typeof command.run === "string" ? ["sh", "-c", command.run] : [...command.run];
  const cwd = posix.resolve(workshop.workdir, command.cwd ?? ".");
  return insideArgs(workshop, [
    ...["env", "-u", "SSH_AUTH_SOCK", "timeout", "-k", "5", `${limitMs / 1000}`],
    ...["sh", "-c", enterWorkdir, "workshop", cwd, ...argv],
  ]);
}

function exitOf(outcome: Outcome): Exit {
  const { code, stdout, stderr, timedOut } = outcome;
  return { code, stdout, stderr, timedOut: timedOut || code === timeoutExitCode };
}

function sandboxFiles(sbx: SbxCli, workshop: Workshop, ready: () => Promise<void>): FileSystemPort {
  const inside = (path: string): string => posix.resolve(workshop.workdir, path);
  return {
    read: async (path) => {
      await ready();
      const outcome = await sbx.run({ args: insideArgs(workshop, ["cat", "--", inside(path)]) });
      if (outcome.code === 0) return outcome.stdout;
      if (outcome.stderr.includes("No such file or directory")) throw missingFile(path, workshop);
      throw new Error(`cannot read ${path} in workshop ${workshop.id}`);
    },
    list: async (path) => {
      await ready();
      const outcome = await sbx.run({
        args: insideArgs(workshop, ["python3", "-c", listingScript, inside(path)]),
      });
      if (outcome.code === 0) return listingIn(outcome.stdout);
      if (outcome.stderr.includes("FileNotFoundError")) throw missingFile(path, workshop);
      throw new Error(`cannot list ${path} in workshop ${workshop.id}`);
    },
    write: async (path, content) => {
      await ready();
      await sbx.must(
        ["exec", "-i", workshop.handle, "--", "sh", "-c", writeFromStdin, "workshop", inside(path)],
        { input: content },
      );
    },
  };
}

function sandboxDisplay(
  sbx: SbxCli,
  workshop: Workshop,
  now: () => Date,
  awoken: () => Promise<WorkshopHealth>,
): DisplayPort {
  return {
    snapshot: async () => {
      if ((await awoken()) === "down") return undefined;
      const outcome = await sbx.run({ args: insideArgs(workshop, displayCommand) });
      const png = outcome.stdout.trim();
      if (outcome.code !== 0 || png === "") return undefined;
      return { png, at: now().toISOString() };
    },
  };
}

interface KeeperIntent {
  stopped(workshop: Workshop): Promise<boolean>;
  stop(workshop: Workshop): Promise<void>;
  start(workshop: Workshop): Promise<void>;
}

function keeperIntent(stateDir: string): KeeperIntent {
  const marker = (workshop: Workshop): string =>
    join(stateDir, "workshops", workshop.id, "sbx-stopped");
  return {
    stopped: (workshop) =>
      readFile(marker(workshop)).then(
        () => true,
        () => false,
      ),
    stop: async (workshop) => {
      await mkdir(join(stateDir, "workshops", workshop.id), { recursive: true });
      await writeFile(marker(workshop), "", "utf8");
    },
    start: (workshop) => rm(marker(workshop), { force: true }),
  };
}

function verbOf(args: readonly string[]): string {
  return args.find((arg) => !arg.startsWith("-")) ?? "";
}

function saidBy(outcome: Outcome): string {
  const said = [outcome.stderr, lastParagraph(outcome.stdout)]
    .map((text) => text.trim())
    .filter((text) => text !== "");
  return [...new Set(said)].join(" · ").replace(/\s+/g, " ").slice(0, saidLimit);
}

const saidLimit = 600;

function lastParagraph(text: string): string {
  return (
    text
      .trim()
      .split(/\r?\n\s*\r?\n/)
      .at(-1) ?? ""
  );
}
