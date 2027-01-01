import type { ToolCallPart } from "../messages.ts";
import { isRecord, objectAt } from "../models/adapters/json.ts";
import { ProviderStreamError } from "./errors.ts";
import { type SseStatus, sseJsonEvents } from "./sse.ts";
import { ToolCallAssembler } from "./wire-parts.ts";

export class ChatStream {
  private readonly status: SseStatus = {};
  private readonly calls: ToolCallAssembler;
  private reason: string | undefined;
  private choiceFailed = false;
  private damaged = false;

  constructor(
    private readonly provider: string,
    private readonly newCallId?: () => string,
  ) {
    this.calls = new ToolCallAssembler(provider);
  }

  events(body: ReadableStream<Uint8Array>): AsyncIterable<unknown> {
    return sseJsonEvents(this.provider, body, this.status);
  }

  get finished(): boolean {
    return this.reason !== undefined;
  }

  collectTools(choice: unknown): boolean {
    const fragments = objectAt(choice, "delta").tool_calls;
    const { error, finish_reason: finish } = objectAt(choice);
    if (error != null) this.choiceFailed = true;
    if (finish != null && typeof finish !== "string") this.damaged = true;
    const reason = typeof finish === "string" ? finish : undefined;
    const hasTools = fragments != null && (!Array.isArray(fragments) || fragments.length > 0);
    if (this.finished && (hasTools || (reason !== undefined && reason !== this.reason))) {
      this.damaged = true;
    }
    if (Array.isArray(fragments)) {
      for (const fragment of fragments) this.add(fragment);
    } else if (hasTools) {
      this.damaged = true;
    }
    this.reason ??= reason;
    return hasTools;
  }

  completedTools(): ToolCallPart[] {
    const calls = this.calls.completed();
    if (calls.length === 0 && !this.damaged && this.reason !== "tool_calls") return calls;
    if (this.choiceFailed) this.fail("the server reported an error during a tool request");
    if (this.reason === "length") this.fail("the model reached its output limit");
    if (this.reason !== undefined && !successfulReasons.has(this.reason)) {
      this.fail("the server stopped the reply before completing its tool calls");
    }
    if (!this.finished && !this.status.done) this.fail("the stream ended during a tool request");
    if (this.damaged || this.status.malformed || calls.length === 0 || calls.some(incomplete)) {
      this.fail("the model sent an incomplete tool request");
    }
    const newCallId = this.newCallId;
    return newCallId === undefined
      ? calls
      : calls.map((call) => ({ ...call, callId: newCallId() }));
  }

  private add(fragment: unknown): void {
    const { index = 0, id, type, function: fn } = objectAt(fragment);
    const { name, arguments: args } = objectAt(fn);
    if (
      !isRecord(fragment) ||
      (type != null && type !== "function") ||
      (fn != null && !isRecord(fn)) ||
      (id != null && typeof id !== "string") ||
      (name != null && typeof name !== "string") ||
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      (args != null && typeof args !== "string")
    ) {
      this.damaged = true;
      return;
    }
    const consistent = this.calls.add(index, {
      id: id ?? undefined,
      name: name ?? undefined,
      argumentsJson: args ?? undefined,
    });
    if (!consistent) this.damaged = true;
  }

  private fail(reason: string): never {
    throw new ProviderStreamError(this.provider, `${reason}. No tools from this reply ran.`);
  }
}

const successfulReasons = new Set(["tool_calls", "function_call", "stop"]);

function incomplete(call: ToolCallPart): boolean {
  return call.name.trim() === "" || !isRecord(call.arguments);
}
