import {
  carriesItsBytes,
  type ImagePart,
  type ImageReference,
  type ToolCallPart,
} from "../messages.ts";
import { ProviderStreamError } from "./errors.ts";

export interface ToolCallFragment {
  id?: string | undefined;
  name?: string | undefined;
  argumentsJson?: string | undefined;
}

export class ToolCallAssembler {
  private readonly pending = new Map<number, PendingToolCall>();

  constructor(private readonly provider: string) {}

  /** Returns false if a fragment contradicts the first nonempty header at this index. */
  add(index: number, fragment: ToolCallFragment): boolean {
    const existing = this.pending.get(index) ?? { id: "", name: "", argumentsJson: "" };
    const argumentsJson = existing.argumentsJson + (fragment.argumentsJson ?? "");
    if (argumentsJson.length > maxToolArgumentChars) {
      throw new ProviderStreamError(this.provider, "tool-call arguments exceeded the size ceiling");
    }
    this.pending.set(index, {
      id: firstSet(existing.id, fragment.id),
      name: firstSet(existing.name, fragment.name),
      argumentsJson,
    });
    return (
      (!existing.id || !fragment.id || existing.id === fragment.id) &&
      (!existing.name || !fragment.name || existing.name === fragment.name)
    );
  }

  take(index: number): ToolCallPart | undefined {
    const call = this.pending.get(index);
    if (call === undefined) return undefined;
    this.pending.delete(index);
    return toolCallPart(index, call);
  }

  completed(): ToolCallPart[] {
    return [...this.pending]
      .sort(([left], [right]) => left - right)
      .map(([index, call]) => toolCallPart(index, call));
  }
}

export function parseToolArguments(raw: string): unknown {
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function imageDataUrl(part: ImagePart): string {
  return `data:${part.mediaType};base64,${part.data}`;
}

/** Whatever asks a model loads a picture from its file first, so a bare reference is not sent. */
export function loadedImages(part: ImagePart | ImageReference): ImagePart[] {
  return carriesItsBytes(part) ? [part] : [];
}

const maxToolArgumentChars = 1_048_576;

interface PendingToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

function toolCallPart(index: number, call: PendingToolCall): ToolCallPart {
  return {
    type: "tool-call",
    callId: call.id !== "" ? call.id : `call_${index}`,
    name: call.name,
    arguments: parseToolArguments(call.argumentsJson),
  };
}

function firstSet(current: string, incoming: string | undefined): string {
  return current !== "" ? current : (incoming ?? "");
}
