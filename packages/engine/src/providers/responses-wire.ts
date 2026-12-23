import {
  type Message,
  messageText,
  ownedBy,
  type Part,
  type ProviderStateOwner,
  type ToolCallPart,
} from "../messages.ts";
import { effortInForce, type ProviderRequest, type ToolDefinition } from "../provider.ts";
import { imageDataUrl, loadedImages } from "./wire-parts.ts";

// The Responses surface rejects an empty instructions field, so a neutral
// fallback stands in when no system prompt was assembled.
const defaultInstructions = "You are a helpful assistant.";

export function toResponsesRequest(
  request: ProviderRequest,
  model: string,
  owner?: ProviderStateOwner,
): object {
  const reasoning = reasoningOf(request);
  const comparisonResponseId = comparisonResponseIdOf(request, model);
  return {
    model,
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
    ...(reasoning !== undefined && { reasoning }),
    instructions: request.systemPrompt === "" ? defaultInstructions : request.systemPrompt,
    input: request.messages.flatMap((message) => toInputItems(message, owner)),
    ...(request.tools.length > 0 && { tools: request.tools.map(toWireTool) }),
    ...(comparisonResponseId !== undefined && {
      prompt_cache_options: { comparison_response_id: comparisonResponseId },
    }),
  };
}

export function reportsCacheDiagnostics(model: string): boolean {
  const generation = /^gpt-(\d+)(?:\.(\d+))?/.exec(model.slice(model.lastIndexOf("/") + 1));
  if (generation === null) return false;
  const major = Number(generation[1]);
  const minor = Number(generation[2] ?? "0");
  return (
    major > diagnosedSince.major ||
    (major === diagnosedSince.major && minor >= diagnosedSince.minor)
  );
}

const diagnosedSince = { major: 5, minor: 6 };

function reasoningOf(request: ProviderRequest): object | undefined {
  const effort = effortInForce(request);
  if (effort === undefined && request.thinking !== true) return undefined;
  return {
    ...(effort !== undefined && { effort }),
    ...(request.thinking === true && { summary: "auto" }),
  };
}

function comparisonResponseIdOf(request: ProviderRequest, model: string): string | undefined {
  const previous = request.cacheDiagnostics?.previousResponseId;
  return previous === undefined || previous === null || !reportsCacheDiagnostics(model)
    ? undefined
    : previous;
}

function toInputItems(message: Message, owner: ProviderStateOwner | undefined): object[] {
  switch (message.role) {
    case "system":
      return [roleItem("system", [{ type: "input_text", text: messageText(message) }])];
    case "user":
      return [roleItem("user", message.parts.flatMap(userContentPart))];
    case "assistant":
      return message.parts.flatMap((part) => assistantItem(part, owner));
    case "tool":
      return message.parts.flatMap((part) =>
        part.type === "tool-result"
          ? [{ type: "function_call_output", call_id: part.callId, output: part.output }]
          : [],
      );
  }
}

function roleItem(role: string, content: object[]): object {
  return { role, content };
}

function userContentPart(part: Part): object[] {
  switch (part.type) {
    case "text":
      return [{ type: "input_text", text: part.text }];
    case "image":
      return loadedImages(part).map((image) => ({
        type: "input_image",
        image_url: imageDataUrl(image),
      }));
    default:
      return [];
  }
}

function assistantItem(part: Part, owner: ProviderStateOwner | undefined): object[] {
  switch (part.type) {
    case "text":
      return part.text === ""
        ? []
        : [roleItem("assistant", [{ type: "output_text", text: part.text }])];
    case "tool-call":
      return [functionCallItem(part)];
    case "redacted-thinking":
      return ownedBy(part, owner) ? reasoningItem(part.data) : [];
    default:
      return [];
  }
}

function functionCallItem(call: ToolCallPart): object {
  return {
    type: "function_call",
    call_id: call.callId,
    name: call.name,
    arguments: JSON.stringify(call.arguments),
  };
}

function reasoningItem(data: string): object[] {
  try {
    const item: unknown = JSON.parse(data);
    return typeof item === "object" && item !== null ? [item] : [];
  } catch {
    return [];
  }
}

function toWireTool(tool: ToolDefinition): object {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}
