export type Role = "system" | "user" | "assistant" | "tool";

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart {
  type: "image";
  mediaType: string;
  data: string;
}

/** A picture by what it is and where its bytes are kept: the form a log and a reader hold. */
export interface ImageReference {
  type: "image";
  mediaType: string;
  bytes: number;
  id: string;
}

export function carriesItsBytes(part: Part): part is ImagePart {
  return part.type === "image" && "data" in part;
}

export function isImageReference(part: Part): part is ImageReference {
  return part.type === "image" && !("data" in part);
}

export interface ThinkingPart {
  type: "thinking";
  thinking: string;
  signature: string;
}

export interface ProviderStateOwner {
  provider: string;
  model: string;
}

export interface RedactedThinkingPart {
  type: "redacted-thinking";
  data: string;
  owner?: ProviderStateOwner;
}

export interface VisibleThinkingPart {
  type: "visible-thinking";
  text: string;
}

export function ownedBy(
  part: RedactedThinkingPart,
  owner: ProviderStateOwner | undefined,
): boolean {
  if (part.owner === undefined) return true;
  return (
    owner !== undefined &&
    part.owner.provider === owner.provider &&
    part.owner.model === owner.model
  );
}

export interface ToolCallPart {
  type: "tool-call";
  callId: string;
  name: string;
  arguments: unknown;
}

export interface SpillReference {
  id: string;
  bytes: number;
  elidedFrom: number;
  elidedTo: number;
}

export interface ToolResultPart {
  type: "tool-result";
  callId: string;
  output: string;
  isError: boolean;
  spill?: SpillReference;
  exitCode?: number;
  fact?: ToolFact;
}

export type ToolFact = TemperamentFact;

export interface TemperamentFact {
  kind: "temperament";
  manner: string;
  favourite: string;
}

export type Part =
  | TextPart
  | ImagePart
  | ImageReference
  | ThinkingPart
  | RedactedThinkingPart
  | VisibleThinkingPart
  | ToolCallPart
  | ToolResultPart;

export interface Message {
  role: Role;
  parts: Part[];
}

export type ServedPart = Exclude<Part, ImagePart>;

export interface ServedMessage {
  role: Role;
  parts: ServedPart[];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  costUsd?: number;
  /** Covered by a plan, or paid in a way the program that did the work did not say. Left out, by the token. */
  billed?: "plan" | "unknown";
}

export function textMessage(role: Role, text: string): Message {
  return { role, parts: [{ type: "text", text }] };
}

export function promptMessage(text: string, images: readonly ImagePart[] = []): Message {
  const words: TextPart[] = text === "" && images.length > 0 ? [] : [{ type: "text", text }];
  return { role: "user", parts: [...words, ...images] };
}

export function messageText(message: Message): string {
  return message.parts
    .filter((part): part is TextPart => part.type === "text")
    .map((part) => part.text)
    .join("");
}

export function toolCalls(message: Message): ToolCallPart[] {
  return message.parts.filter((part): part is ToolCallPart => part.type === "tool-call");
}
