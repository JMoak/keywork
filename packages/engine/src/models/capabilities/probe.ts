import { probeToolCalls, withToolCallProbe } from "../adapters/behaviour.ts";
import {
  DiscoveryReadError,
  discoveryReads,
  EndpointUnreachableError,
  type ProbeHttp,
} from "../adapters/http.ts";
import { type ListedModel, listedModels, listedRecord } from "../adapters/listed.ts";
import { serverAdapters } from "../adapters/registry.ts";
import type { ServerAdapter, ServerInventory, ServerProbe } from "../adapters/types.ts";
import { type HealthReading, healthReading } from "../health/types.ts";
import type { CapabilityCache } from "./cache.ts";
import { mayHoldAConversation } from "./eligibility.ts";
import { type IdentifiedServer, identifyServer } from "./fingerprint.ts";
import { RetiredToolCheckError, withToolCheckFinding } from "./tool-checks.ts";
import type { CapabilityRecord, ServerFingerprint, ServerKind } from "./types.ts";

export interface CapabilityProbeOptions {
  http: ProbeHttp;
  cache: CapabilityCache;
  now?: (() => Date) | undefined;
  adapters?: readonly ServerAdapter[] | undefined;
  preferred?: readonly ServerKind[] | undefined;
  models?: readonly string[] | undefined;
  behaviour?: boolean | undefined;
  refresh?: boolean | undefined;
}

export type ServerProbeResult =
  | { status: "unreachable"; root: string; detail: string; health: HealthReading }
  | {
      status: "unrecognized";
      root: string;
      listedOnly: readonly string[];
      records: readonly CapabilityRecord[];
    }
  | {
      status: "recognized";
      root: string;
      fingerprint: ServerFingerprint;
      inventory: ServerInventory | null;
      records: readonly CapabilityRecord[];
    };

export async function probeServer(
  root: string,
  options: CapabilityProbeOptions,
): Promise<ServerProbeResult> {
  const probe: ServerProbe = {
    http: discoveryReads(root, options.http),
    root,
    now: options.now ?? (() => new Date()),
  };
  try {
    const identified = await identifiedServer(probe, options);
    if (identified?.adapter !== undefined) {
      return await describeServer(probe, identified.adapter, identified.fingerprint, options);
    }
    const listed = await listedModels(probe);
    const records = await listedRecords(probe, listed, identified?.fingerprint, options);
    if (identified === undefined) {
      return {
        status: "unrecognized",
        root,
        listedOnly: listed.map(({ id }) => id),
        records,
      };
    }
    return {
      status: "recognized",
      root,
      fingerprint: identified.fingerprint,
      inventory: null,
      records,
    };
  } catch (cause) {
    if (cause instanceof EndpointUnreachableError || cause instanceof DiscoveryReadError) {
      options.cache.forgetRecognition(root);
    } else if (!(cause instanceof RetiredToolCheckError)) {
      throw cause;
    }
    const state = cause instanceof DiscoveryReadError ? cause.state : "down";
    const health = healthReading(state, cause.message, probe.now().toISOString());
    return { status: "unreachable", root, detail: cause.message, health };
  }
}

async function identifiedServer(
  probe: ServerProbe,
  options: CapabilityProbeOptions,
): Promise<IdentifiedServer | undefined> {
  const adapters = options.adapters ?? serverAdapters;
  const remembered = options.cache.recognized(probe.root);
  if (remembered === "listed-only") return undefined;
  if (remembered !== undefined && !adapters.some(({ deltas }) => deltas.kind === remembered.kind))
    return { fingerprint: remembered, adapter: undefined };
  const identified = await identifyServer(probe, {
    adapters,
    preferred: [
      ...(remembered === undefined ? [] : [remembered.kind]),
      ...(options.preferred ?? []),
    ],
  });
  options.cache.recognize(probe.root, identified?.fingerprint ?? "listed-only");
  return identified;
}

async function describeServer(
  probe: ServerProbe,
  adapter: ServerAdapter,
  fingerprint: ServerFingerprint,
  options: CapabilityProbeOptions,
): Promise<ServerProbeResult> {
  const inventory = await adapter.inventory(probe);
  options.cache.remember(probe.root, fingerprint);
  const models = options.models ?? [
    ...new Set([
      ...inventory.installed.map((model) => model.id),
      ...inventory.loaded.map((model) => model.id),
    ]),
  ];
  const records: CapabilityRecord[] = [];
  for (const model of models) {
    const describe = () => adapter.describe(probe, model, fingerprint);
    records.push(await recordFor(probe, model, describe, options));
  }
  return { status: "recognized", root: probe.root, fingerprint, inventory, records };
}

async function listedRecords(
  probe: ServerProbe,
  listed: readonly ListedModel[],
  identified: ServerFingerprint | undefined,
  options: CapabilityProbeOptions,
): Promise<CapabilityRecord[]> {
  const models = options.models ?? listed.map(({ id }) => id);
  if (models.length === 0 && identified === undefined) return [];
  const fingerprint = identified ?? listedFingerprint;
  options.cache.remember(probe.root, fingerprint);
  const records: CapabilityRecord[] = [];
  for (const model of models) {
    const facts = listed.find(({ id }) => id === model)?.facts;
    const describe = async () =>
      listedRecord(probe.root, model, fingerprint, probe.now().toISOString(), facts);
    records.push(await recordFor(probe, model, describe, options));
  }
  return records;
}

const listedFingerprint: ServerFingerprint = {
  id: "openai-compatible@unknown",
  kind: "openai-compatible",
  version: null,
  build: null,
  routes: ["/v1/models"],
};

async function recordFor(
  probe: ServerProbe,
  model: string,
  describe: () => Promise<CapabilityRecord>,
  options: CapabilityProbeOptions,
): Promise<CapabilityRecord> {
  const { cache } = options;
  const checks = cache.toolChecks;
  const cached = options.refresh === true ? undefined : cache.record(probe.root, model);
  if (cached !== undefined && !wantsToolCallProbe(cached, options)) return cached;
  const observedCapabilities = cached ?? (await describe());
  if (observedCapabilities.server.id !== cache.fingerprintOf(probe.root)?.id) {
    throw new RetiredToolCheckError();
  }
  const described = withToolCheckFinding(
    observedCapabilities,
    checks.findingFor(probe.root, model),
  );
  const resting = options.refresh !== true && checks.resting(probe.root, model);
  if (!wantsToolCallProbe(described, options) || resting) return recorded(options, described);
  const asking = () => probeToolCalls(probe, model);
  const answer = checks.ask(probe.root, model, asking);
  cache.store(withToolCheckFinding(described, checks.findingFor(probe.root, model)));
  return recorded(options, withToolCallProbe(described, await answer));
}

function recorded(
  options: CapabilityProbeOptions,
  observation: CapabilityRecord,
): CapabilityRecord {
  const { cache, refresh, behaviour } = options;
  cache.store(observation);
  const known = cache.record(observation.endpoint, observation.model) ?? observation;
  return refresh === true && behaviour === true ? { ...known, tools: observation.tools } : known;
}

function wantsToolCallProbe(record: CapabilityRecord, options: CapabilityProbeOptions): boolean {
  return options.behaviour === true && !record.tools.known && mayHoldAConversation(record);
}
