import { z } from "zod";
import type { ChangedFile, FileListing, RefusedConnection, WorkshopHealth } from "./substrate.ts";

export interface PolicyRule {
  readonly scope: string;
  readonly kind: string;
  readonly decision: "allow" | "deny";
  readonly resources: readonly string[];
  readonly active: boolean;
}

export class UnreadableSbxOutput extends Error {
  constructor(command: string, output: string) {
    super(
      `sbx ${command} printed output this adapter does not understand; qualify the parser against the pinned sbx: ${firstLine(output)}`,
    );
    this.name = "UnreadableSbxOutput";
  }
}

export function versionOf(output: string): string {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  if (found === null) throw new UnreadableSbxOutput("version", output);
  return found.slice(1, 4).join(".");
}

export function diskIn(output: string): { usedBytes: number; sizeBytes: number } {
  const cells = output.trim().split(/\r?\n/).at(-1)?.trim().split(/\s+/) ?? [];
  const [sizeKb, usedKb] = [cells[1], cells[2]].map(Number);
  if (cells.length < 6 || !Number.isFinite(sizeKb) || !Number.isFinite(usedKb)) {
    throw new UnreadableSbxOutput("exec df -Pk", output);
  }
  return { usedBytes: (usedKb ?? 0) * 1024, sizeBytes: (sizeKb ?? 0) * 1024 };
}

export function measurementIn(output: string): {
  disk: { usedBytes: number; sizeBytes: number };
  memory: { usedBytes: number; totalBytes: number };
} {
  const lines = output.split(/\r?\n/);
  const header = lines.findIndex((line) => line.startsWith("Filesystem"));
  if (header < 0) throw new UnreadableSbxOutput("exec df -Pk /", output);
  return {
    disk: diskIn(lines.slice(header, header + 2).join("\n")),
    memory: memoryIn(output),
  };
}

export function memoryIn(meminfo: string): { usedBytes: number; totalBytes: number } {
  const total = meminfoKb(meminfo, "MemTotal");
  const available = meminfoKb(meminfo, "MemAvailable");
  if (total === undefined || available === undefined) {
    throw new UnreadableSbxOutput("exec cat /proc/meminfo", meminfo);
  }
  return { usedBytes: (total - available) * 1024, totalBytes: total * 1024 };
}

export function compareVersions(left: string, right: string): number {
  const [a, b] = [left, right].map((version) => version.split(".").map(Number));
  for (let index = 0; index < 3; index += 1) {
    const difference = (a?.[index] ?? 0) - (b?.[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export function healthIn(listing: string, sandbox: string): WorkshopHealth {
  const row = parsed("ls --json", listing, sandboxList).find((each) => each.name === sandbox);
  return row === undefined ? "down" : healthOfStatus(row.status);
}

export function policyRulesIn(listing: string): PolicyRule[] {
  return parsed("policy ls --json", listing, policyList).rules.map((rule) => ({
    scope: rule.scope,
    kind: rule.resource_type,
    decision: rule.decision,
    resources: rule.resources,
    active: rule.status === undefined || rule.status === "active",
  }));
}

export function allowedFor(rules: readonly PolicyRule[], sandbox: string): string[] {
  return rules
    .filter((rule) => rule.active && rule.decision === "allow")
    .filter((rule) => rule.kind === "network" || rule.kind === "http")
    .filter((rule) => rule.scope === "global" || rule.scope === `sandbox:${sandbox}`)
    .flatMap((rule) => rule.resources)
    .filter((resource) => resource !== "");
}

export function refusedConnectionsIn(log: string): RefusedConnection[] {
  return parsed("policy log --json", log, policyLog).blocked.map((entry) => ({
    host: entry.host,
    reason: entry.reason,
    count: entry.count,
    firstAt: entry.first_seen,
    lastAt: entry.last_seen,
  }));
}

export function pendingApprovalsIn(output: string, sandbox: string): string[] {
  try {
    return parsed("policy approval ls --json", output, approvalList)
      .filter((approval) => approval.sandbox_name === sandbox)
      .map((approval) => approval.id);
  } catch {
    return [];
  }
}

export interface ScopedRule {
  readonly id: string;
  readonly decision: string;
  readonly resources: readonly string[];
  readonly methods: readonly string[];
  readonly via: string;
  readonly path?: string;
  readonly query?: string;
}

export function scopedRulesIn(output: string, sandbox: string): ScopedRule[] {
  try {
    return parsed("policy ls --json", output, scopedRules)
      .rules.filter((rule) => rule.scope === `sandbox:${sandbox}`)
      .map((rule) => {
        const target = rule.http_targets[0];
        const query = target?.query?.map(({ name, value_pattern }) => `${name}=${value_pattern}`);
        return {
          id: rule.id,
          decision: rule.decision,
          resources: rule.resources,
          methods: rule.methods,
          via: rule.provenance?.created_via ?? "",
          ...(target?.path !== undefined && { path: target.path }),
          ...(query !== undefined && query.length > 0 && { query: query.join("&") }),
        };
      });
  } catch {
    return [];
  }
}

export function provisionedAllowsIn(output: string, sandbox: string): string[] {
  return scopedRulesIn(output, sandbox)
    .filter((rule) => rule.via === "provisioned" && rule.decision === "allow")
    .flatMap((rule) => rule.resources);
}

export function ruleIdsByResource(
  command: readonly string[],
  output: string,
): Record<string, string[]> | undefined {
  const resources = (command[5] ?? "").split(",").filter((resource) => resource !== "");
  const ids = ruleIdsIn(output);
  if (ids.length !== resources.length) return undefined;
  const byResource: Record<string, string[]> = {};
  resources.forEach((resource, index) => {
    byResource[resource] = [...(byResource[resource] ?? []), ids[index] ?? ""];
  });
  return byResource;
}

export function ruleIdsIn(output: string): string[] {
  return [...output.matchAll(/Added rule ([0-9a-f-]{36})/g)].flatMap((found) =>
    found[1] === undefined ? [] : [found[1]],
  );
}

const approvalList = z.array(z.object({ id: z.string(), sandbox_name: z.string() }));

const scopedRules = z.object({
  rules: z.array(
    z.object({
      id: z.string(),
      scope: z.string(),
      decision: z.string(),
      resources: z.array(z.string()).default([]),
      methods: z.array(z.string()).default([]),
      provenance: z.object({ created_via: z.string().optional() }).optional(),
      http_targets: z
        .array(
          z.object({
            path: z.string().optional(),
            query: z.array(z.object({ name: z.string(), value_pattern: z.string() })).optional(),
          }),
        )
        .default([]),
    }),
  ),
});

export function listingIn(output: string): FileListing {
  return parsed("exec python3 listing", output, fileListing);
}

const fileListing = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("directory"),
    path: z.string(),
    entries: z.array(
      z.object({
        name: z.string(),
        kind: z.enum(["file", "directory", "other"]),
        sizeBytes: z.number(),
      }),
    ),
  }),
  z.object({ kind: z.literal("file"), path: z.string(), sizeBytes: z.number() }),
]);

export function numstatIn(output: string): ChangedFile[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const found = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (found === null) return [];
    const [, added = "-", deleted = "-", path = ""] = found;
    return [{ path, added: Number(added) || 0, deleted: Number(deleted) || 0 }];
  });
}

export function imageNamesIn(usage: string): string[] {
  return parsed("df --json", usage, diskUsage).images.flatMap((image) => image.names);
}

const diskUsage = z.object({
  images: z.array(z.object({ names: z.array(z.string()).default([]) })).default([]),
});

const sandboxList = z.array(z.object({ name: z.string(), status: z.string() }));

const policyList = z.object({
  rules: z.array(
    z.object({
      scope: z.string(),
      resource_type: z.string(),
      decision: z.enum(["allow", "deny"]),
      resources: z.array(z.string()).default([]),
      status: z.string().optional(),
    }),
  ),
});

const policyLog = z.object({
  blocked: z
    .array(
      z.object({
        host: z.string(),
        reason: z.string().default(""),
        count: z.number().default(1),
        first_seen: z.string(),
        last_seen: z.string(),
      }),
    )
    .default([]),
});

function parsed<Shape extends z.ZodType>(
  command: string,
  output: string,
  shape: Shape,
): z.output<Shape> {
  try {
    return shape.parse(JSON.parse(output));
  } catch {
    throw new UnreadableSbxOutput(command, output);
  }
}

function healthOfStatus(status: string): WorkshopHealth {
  if (/not responding|unresponsive/i.test(status)) return "unresponsive";
  switch (status) {
    case "running":
      return "up";
    case "stopped":
      return "resting";
    case "starting":
    case "creating":
      return "starting";
    default:
      return "down";
  }
}

function meminfoKb(meminfo: string, field: string): number | undefined {
  const found = new RegExp(`^${field}:\\s+(\\d+) kB$`, "m").exec(meminfo);
  return found === null ? undefined : Number(found[1]);
}

function firstLine(output: string): string {
  return output.trim().split(/\r?\n/, 1)[0] ?? "";
}
