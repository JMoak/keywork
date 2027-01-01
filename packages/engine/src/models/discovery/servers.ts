import { isLoopbackEndpoint } from "../../inference/references.ts";
import type { ManifestModelServer, NodeManifest } from "../../mesh/discovery/manifest.ts";
import { urlHost } from "../../mesh/transport/tailnet-address.ts";
import {
  DiscoveryReadError,
  discoveryReads,
  EndpointUnreachableError,
  joinUrl,
  type ProbeHttp,
} from "../adapters/http.ts";
import { adapterFor } from "../adapters/registry.ts";
import type { ServerProbe } from "../adapters/types.ts";
import { identifyServer } from "../capabilities/fingerprint.ts";
import { isServerKind } from "../capabilities/record.ts";
import type { ServerKind } from "../capabilities/types.ts";

export interface KnownPort {
  port: number;
  kinds: readonly ServerKind[];
}

export interface LocalServerPreset {
  name: string;
  label: string;
  kind: ServerKind;
  port: number;
}

export const localServerPresets: readonly LocalServerPreset[] = [
  { name: "ollama", label: "Ollama", kind: "ollama", port: 11434 },
  { name: "lmstudio", label: "LM Studio", kind: "lm-studio", port: 1234 },
  { name: "llamacpp", label: "llama.cpp server", kind: "llama-server", port: 9931 },
  { name: "vllm", label: "vLLM", kind: "vllm", port: 8000 },
];

export const knownServerPorts: readonly KnownPort[] = [
  { port: 11434, kinds: ["ollama"] },
  { port: 9931, kinds: ["llama-server"] },
  { port: 8080, kinds: ["llama-swap", "mlx-lm", "llama-server"] },
  { port: 1234, kinds: ["lm-studio"] },
  { port: 8000, kinds: ["vllm"] },
  { port: 30000, kinds: ["sglang"] },
];

export type DiscoverySource = "advertised" | "probed" | "connection";

export interface DiscoveredServer {
  node: string;
  root: string;
  port: number;
  kind: ServerKind;
  source: DiscoverySource;
  auth: "none" | "key";
  advertised: { installed: readonly string[]; loaded: readonly string[] } | null;
  connection?: string | undefined;
}

export interface ConnectedServer {
  name: string;
  node: string;
  root: string;
  auth: "none" | "key";
  headers?: Readonly<Record<string, string>> | undefined;
}

export interface ScanOptions {
  http: ProbeHttp;
  ports?: readonly KnownPort[] | undefined;
  now?: (() => Date) | undefined;
}

export function serversFromManifest(
  node: string,
  address: string,
  manifest: NodeManifest,
): DiscoveredServer[] {
  return manifest.modelServers.map((server) => ({
    node,
    root: rootOf(address, server.port),
    port: server.port,
    kind: isServerKind(server.kind) ? server.kind : "openai-compatible",
    source: "advertised",
    auth: server.auth,
    advertised: { installed: server.installed, loaded: server.loaded },
  }));
}

export async function scanHost(
  node: string,
  address: string,
  options: ScanOptions,
): Promise<DiscoveredServer[]> {
  const found = await Promise.all(
    (options.ports ?? knownServerPorts).map((known) =>
      scanPort(node, address, known, options).catch(omitUnavailable),
    ),
  );
  return found.filter((server) => server !== undefined);
}

export function mergeDiscovered(
  advertised: readonly DiscoveredServer[],
  probed: readonly DiscoveredServer[],
): DiscoveredServer[] {
  const roots = new Set(advertised.map((server) => server.root));
  return [...advertised, ...probed.filter((server) => !roots.has(server.root))];
}

export function withConnections(
  found: readonly DiscoveredServer[],
  connected: readonly ConnectedServer[],
): DiscoveredServer[] {
  const named = found.map((server) => {
    const connection = connected.find((candidate) => sameServer(candidate.root, server.root));
    return connection === undefined ? server : { ...server, connection: connection.name };
  });
  const unfound = connected.filter(
    (connection) => !found.some((server) => sameServer(server.root, connection.root)),
  );
  return [...named, ...unfound.map(connectedServer)];
}

export function sameServer(left: string, right: string): boolean {
  const a = addressOf(left);
  const b = addressOf(right);
  if (a === undefined || b === undefined) return left === right;
  return a.port === b.port && (a.host === b.host || (a.loopback && b.loopback));
}

function connectedServer(connection: ConnectedServer): DiscoveredServer {
  return {
    node: connection.node,
    root: connection.root,
    port: addressOf(connection.root)?.port ?? 0,
    kind: "openai-compatible",
    source: "connection",
    auth: connection.auth,
    advertised: null,
    connection: connection.name,
  };
}

function addressOf(root: string): { host: string; port: number; loopback: boolean } | undefined {
  try {
    const url = new URL(root);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    return { host, port, loopback: isLoopbackEndpoint(root) };
  } catch {
    return undefined;
  }
}

export async function advertiseLocalServers(options: ScanOptions): Promise<ManifestModelServer[]> {
  const servers = await scanHost("self", "127.0.0.1", options);
  const adverts = await Promise.all(
    servers.map((server) => advertisementOf(server, options).catch(omitUnavailable)),
  );
  return adverts.filter((advert) => advert !== undefined);
}

export function rootOf(address: string, port: number): string {
  return `http://${urlHost(address)}:${port}`;
}

async function advertisementOf(
  server: DiscoveredServer,
  options: ScanOptions,
): Promise<ManifestModelServer> {
  const inventory = await adapterFor(server.kind)?.inventory(discoveryProbe(server.root, options));
  return {
    kind: server.kind,
    port: server.port,
    auth: server.auth,
    installed: inventory?.installed.map((model) => model.id) ?? [],
    loaded: inventory?.loaded.map((model) => model.id) ?? [],
  };
}

async function scanPort(
  node: string,
  address: string,
  known: KnownPort,
  options: ScanOptions,
): Promise<DiscoveredServer | undefined> {
  const root = rootOf(address, known.port);
  const probe = discoveryProbe(root, options);
  const identified = await identifyServer(probe, { preferred: known.kinds });
  const found = (kind: ServerKind, auth: "none" | "key"): DiscoveredServer => ({
    node,
    root,
    port: known.port,
    kind,
    source: "probed",
    auth,
    advertised: null,
  });
  if (identified !== undefined) return found(identified.fingerprint.kind, "none");
  const listing = await probe.http.get(joinUrl(root, "/v1/models"));
  if (listing.status === 401 || listing.status === 403) return found("openai-compatible", "key");
  return listing.ok ? found("openai-compatible", "none") : undefined;
}

function discoveryProbe(root: string, options: ScanOptions): ServerProbe {
  return { http: discoveryReads(root, options.http), root, now: options.now ?? (() => new Date()) };
}

function omitUnavailable(cause: unknown): undefined {
  if (cause instanceof EndpointUnreachableError || cause instanceof DiscoveryReadError)
    return undefined;
  throw cause;
}
