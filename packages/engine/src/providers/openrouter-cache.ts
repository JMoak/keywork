import { openRouterRequestSupport } from "./openrouter-limits.ts";

export function cachesAsAnthropic(baseUrl: string, model: string): boolean {
  return openRouterRequestSupport(baseUrl) !== undefined && model.startsWith(anthropicModels);
}

// OpenRouter passes a content part's cache_control through to Anthropic, which caches the
// prefix up to each marked part: here the system prompt (and the tools before it) and the
// newest two messages, so each step reads what the step before it wrote.
export function withCacheBreakpoints(wire: object): object {
  const { messages } = wire as { messages?: unknown };
  if (!Array.isArray(messages)) return wire;
  const held = messages as WireMessage[];
  const marked = new Set([...firstSystemOf(held), ...newestCarriers(held)]);
  return {
    ...wire,
    messages: held.map((message, at) => (marked.has(at) ? withBreakpoint(message) : message)),
  };
}

const anthropicModels = "anthropic/";

const newestMarked = 2;

const breakpoint = { type: "ephemeral" } as const;

interface WireMessage {
  role: string;
  content?: unknown;
}

interface TextPart {
  type: "text";
  text: string;
}

function firstSystemOf(messages: readonly WireMessage[]): number[] {
  const at = messages.findIndex((message) => message.role === "system" && carries(message));
  return at === -1 ? [] : [at];
}

function newestCarriers(messages: readonly WireMessage[]): number[] {
  const carriers = messages.flatMap((message, at) =>
    message.role !== "system" && carries(message) ? [at] : [],
  );
  return carriers.slice(-newestMarked);
}

function carries({ content }: WireMessage): boolean {
  if (typeof content === "string") return content !== "";
  return Array.isArray(content) && content.some(isText);
}

function withBreakpoint(message: WireMessage): WireMessage {
  const { content } = message;
  if (typeof content === "string")
    return { ...message, content: [{ type: "text", text: content, cache_control: breakpoint }] };
  const parts = content as unknown[];
  const last = parts.findLastIndex(isText);
  return {
    ...message,
    content: parts.map((part, at) =>
      at === last ? { ...(part as TextPart), cache_control: breakpoint } : part,
    ),
  };
}

function isText(part: unknown): part is TextPart {
  const { type, text } = (part ?? {}) as Partial<TextPart>;
  return type === "text" && typeof text === "string" && text !== "";
}
