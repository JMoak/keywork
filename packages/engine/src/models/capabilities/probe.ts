import { probeToolCalls, withToolCallProbe } from "../adapters/behaviour.ts";
import { EndpointUnreachableError, type ProbeHttp, sharingReplies } from "../adapters/http.ts";
import { type ListedModel, listedModels, listedRecord } from "../adapters/listed.ts";
import type { ServerAdapter, ServerInventory, ServerProbe } from "../adapters/types.ts";
import type { CapabilityCache } from "./cache.ts";
import { identifyServer } from "./fingerprint.ts";
import { withToolCheckFinding } from "./tool-checks.ts";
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
  | { status: "unreachable"; root: string; detail: string }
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
    http: sharingReplies(options.http),
    root,
    now: options.now ?? (() => new Date()),
  };
  try {
    const identified = await identifyServer(probe, {
      ...(options.adapters !== undefined && { adapters: options.adapters }),
      ...(options.preferred !== undefined && { preferred: options.preferred }),
    });
    if (identified !== undefined) options.cache.remember(root, identified.fingerprint);
    if (identified?.adapter !== undefined) {
      return await describeServer(probe, identified.adapter, identified.fingerprint, options);
    }
    const listed = await listedModels(probe);
    if (identified === undefined) {
      return {
        status: "unrecognized",
        root,
        listedOnly: listed.map(({ id }) => id),
        records: await listedRecords(probe, listed, listedFingerprint, options),
      };
    }
    return {
      status: "recognized",
      root,
      fingerprint: identified.fingerprint,
      inventory: null,
      records: await listedRecords(probe, listed, identified.fingerprint, options),
    };
  } catch (cause) {
    if (cause instanceof EndpointUnreachableError) {
      return { status: "unreachable", root, detail: cause.message };
    }
    throw cause;
  }
}

async function describeServer(
  probe: ServerProbe,
  adapter: ServerAdapter,
  fingerprint: ServerFingerprint,
  options: CapabilityProbeOptions,
): Promise<ServerProbeResult> {
  const inventory = await adapter.inventory(probe);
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
  fingerprint: ServerFingerprint,
  options: CapabilityProbeOptions,
): Promise<CapabilityRecord[]> {
  const models = options.models ?? listed.map(({ id }) => id);
  if (models.length === 0) return [];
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
  const described = withToolCheckFinding(
    cached ?? (await describe()),
    checks.findingFor(probe.root, model),
  );
  const resting = options.refresh !== true && checks.resting(probe.root, model);
  if (!wantsToolCallProbe(described, options) || resting) return stored(cache, described);
  const asking = () => probeToolCalls(probe, model);
  const answer = checks.ask(probe.root, model, asking);
  stored(cache, withToolCheckFinding(described, checks.findingFor(probe.root, model)));
  return stored(cache, withToolCallProbe(described, await answer));
}

function stored(cache: CapabilityCache, record: CapabilityRecord): CapabilityRecord {
  cache.store(record);
  return cache.record(record.endpoint, record.model) ?? record;
}

function wantsToolCallProbe(record: CapabilityRecord, options: CapabilityProbeOptions): boolean {
  const generatesText = !record.modalities.known || record.modalities.value.output.includes("text");
  return options.behaviour === true && !record.tools.known && generatesText;
}
