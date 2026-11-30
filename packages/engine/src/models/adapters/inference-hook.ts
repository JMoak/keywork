import type { ModelCapabilities } from "../../capabilities.ts";
import { isTailnetEndpoint } from "../../inference/references.ts";
import type { InferenceBinding, ProviderRegistration } from "../../inference/types.ts";
import type { Provider } from "../../provider.ts";
import type { AuthHeaders, FetchLike } from "../../providers/transport.ts";
import type { CapabilityRecord, ServerKind } from "../capabilities/types.ts";
import { localityOf } from "../policy/locality.ts";
import { joinUrl, serverRootOf } from "./http.ts";
import { listedChat } from "./listed.ts";
import { adapterFor } from "./registry.ts";
import type { ChatOptions, FieldMemory, ServerInventory, TurnUsageReport } from "./types.ts";

export interface LocalServerDirectory {
  kindOf(root: string): ServerKind | undefined;
  record(root: string, model: string): CapabilityRecord | undefined;
  fieldMemory(root: string, model: string): FieldMemory;
  measuredDecode?(root: string, model: string, tokensPerSecond: number): void;
}

export interface LocalServerProviderOptions {
  directory: LocalServerDirectory;
  authHeaders?: AuthHeaders | undefined;
  fetchFn?: FetchLike | undefined;
  onUsage?: ((binding: InferenceBinding, report: TurnUsageReport) => void) | undefined;
}

export function localServerProvider(
  binding: InferenceBinding,
  options: LocalServerProviderOptions,
): Provider | undefined {
  if (binding.protocol !== "chat-completions") return undefined;
  const root = serverRootOf(binding.registration.endpoint);
  const chat = chatFor(options.directory.kindOf(root), root);
  if (chat === undefined) return undefined;
  const model = binding.reference.model;
  const replay = options.directory.record(root, model)?.reasoningReplay;
  return chat({
    name: binding.registration.name,
    root,
    model,
    authHeaders: options.authHeaders,
    fetchFn: options.fetchFn,
    replayReasoning: replay?.known === true && replay.value,
    fieldMemory: options.directory.fieldMemory(root, model),
    onUsage: (report) => {
      const decode = report.usage?.tokS ?? null;
      if (decode !== null && decode > 0) options.directory.measuredDecode?.(root, model, decode);
      options.onUsage?.(binding, report);
    },
  });
}

export function registrationFor(
  name: string,
  root: string,
  inventory: ServerInventory,
  records: readonly CapabilityRecord[],
): ProviderRegistration {
  return {
    name,
    protocol: "chat-completions",
    endpoint: joinUrl(root, "/v1"),
    credential: { kind: "none" },
    models: inventory.installed.map((installed) => ({
      id: installed.id,
      origin: "reported",
      capabilities: capabilitiesOf(records.find((record) => record.model === installed.id)),
    })),
    openCatalog: false,
    enabled: true,
    insecureTransport: isTailnetEndpoint(root),
  };
}

export { isTailnetEndpoint };

function chatFor(
  kind: ServerKind | undefined,
  root: string,
): ((options: ChatOptions) => Provider) | undefined {
  if (kind === undefined) return undefined;
  const adapter = adapterFor(kind);
  if (adapter !== undefined) return adapter.chat;
  return localityOf(root) === "local" ? listedChat : undefined;
}

function capabilitiesOf(record: CapabilityRecord | undefined): ModelCapabilities {
  if (record === undefined) return { input: ["text"], toolCalls: false };
  const images = record.imageInput.known && record.imageInput.value !== "none";
  return {
    input: images ? ["text", "image"] : ["text"],
    toolCalls: record.tools.known && record.tools.value,
    ...(record.contextAllocated.known && { contextWindow: record.contextAllocated.value }),
  };
}
