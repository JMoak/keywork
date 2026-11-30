import type { Provider } from "../../provider.ts";
import { blankRecord, known } from "../capabilities/record.ts";
import type {
  CapabilityRecord,
  Evidence,
  Modalities,
  ServerFingerprint,
} from "../capabilities/types.ts";
import { EndpointUnreachableError, joinUrl } from "./http.ts";
import { arrayAt, isRecord, numberAt, stringAt } from "./json.ts";
import { localChatProvider } from "./local-chat.ts";
import type { ChatOptions, ServerDeltas, ServerProbe } from "./types.ts";

export type ListedInput = "text" | "image";

export interface ListedFacts {
  contextLength?: number;
  input?: readonly ListedInput[];
  modalities?: Modalities;
  toolCalls?: boolean;
}

export interface ListedModel {
  id: string;
  facts: ListedFacts;
}

export const listedDeltas: ServerDeltas = {
  kind: "openai-compatible",
  defaultPort: 8000,
  versionTested: "OpenAI chat completions, known by its /v1/models list",
  droppedChatFields: [],
  honoredToolChoice: null,
  imageInput: "base64",
  reasoningDeltaFields: ["reasoning", "reasoning_content"],
  saturationStatuses: [429, 503],
  usageShape: "openai-chat",
  rules: { listing: "https://platform.openai.com/docs/api-reference/models/list" },
};

export function listedChat(options: ChatOptions): Provider {
  return localChatProvider(listedDeltas, options);
}

export async function listedModels(probe: ServerProbe): Promise<ListedModel[]> {
  try {
    const reply = await probe.http.get(joinUrl(probe.root, listingRoute));
    return arrayAt(reply.body, "data").flatMap((entry) => {
      const id = stringAt(entry, "id");
      return id === undefined || id === "" ? [] : [{ id, facts: listedFactsOf(entry) }];
    });
  } catch (cause) {
    if (cause instanceof EndpointUnreachableError) return [];
    throw cause;
  }
}

export function listedFactsOf(entry: unknown): ListedFacts {
  const contextLength = tokenCount(entry, "context_length") ?? tokenCount(entry, "max_model_len");
  const takes = stringsAt(entry, "architecture", "input_modalities");
  const gives = stringsAt(entry, "architecture", "output_modalities");
  const input = takes?.filter(isListedInput);
  const parameters = stringsAt(entry, "supported_parameters");
  return {
    ...(contextLength !== undefined && { contextLength }),
    ...(input !== undefined && input.length > 0 && { input }),
    ...(takes !== undefined &&
      gives !== undefined && { modalities: { input: takes, output: gives } }),
    ...(parameters !== undefined && { toolCalls: parameters.includes("tools") }),
  };
}

export function listedRecord(
  root: string,
  model: string,
  server: ServerFingerprint,
  probedAt: string,
  facts: ListedFacts = {},
): CapabilityRecord {
  const record = blankRecord(root, model, server, probedAt);
  return {
    ...record,
    ...(facts.contextLength !== undefined && {
      contextAllocated: known(facts.contextLength, fromTheList),
    }),
    ...(facts.input !== undefined && {
      imageInput: known(facts.input.includes("image") ? "base64" : "none", fromTheList),
    }),
    ...(facts.modalities !== undefined && { modalities: known(facts.modalities, fromTheList) }),
    ...(facts.toolCalls === false && { tools: known(false, fromTheList) }),
  };
}

const listingRoute = "/v1/models";

const fromTheList: Evidence = { source: "native-route", route: listingRoute };

function tokenCount(entry: unknown, field: string): number | undefined {
  const count = numberAt(entry, field);
  return count !== undefined && Number.isInteger(count) && count > 0 ? count : undefined;
}

function stringsAt(value: unknown, ...keys: readonly string[]): string[] | undefined {
  const found = keys.reduce<unknown>(
    (node, key) => (isRecord(node) ? node[key] : undefined),
    value,
  );
  return Array.isArray(found) ? found.filter((item) => typeof item === "string") : undefined;
}

function isListedInput(modality: string): modality is ListedInput {
  return modality === "text" || modality === "image";
}
