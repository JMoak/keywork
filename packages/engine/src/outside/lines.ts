import { isRecord } from "./fields.ts";

export type RequestId = string | number;

export type PeerAnswer = Promise<unknown> | undefined;

export interface PeerHandlers {
  noticed(method: string, params: unknown): void;
  asked(method: string, params: unknown): PeerAnswer;
}

export class LineFloodError extends Error {
  constructor(limit: number) {
    super(`it sent over ${limit} characters without a line end`);
    this.name = "LineFloodError";
  }
}

export class PeerRefusalError extends Error {
  constructor(
    readonly method: string,
    message: string,
  ) {
    super(message);
    this.name = "PeerRefusalError";
  }
}

export class PeerSilentError extends Error {
  constructor(readonly method: string) {
    super(`no answer to ${method}`);
    this.name = "PeerSilentError";
  }
}

export class LineReader {
  private readonly pieces: string[] = [];
  private held = 0;
  private flooded = false;

  constructor(
    private readonly take: (message: unknown) => void,
    private readonly flood: (error: LineFloodError) => void,
    private readonly limit = maxLineChars,
  ) {}

  receive(chunk: string): void {
    let rest = chunk;
    while (!this.flooded) {
      const newline = rest.indexOf("\n");
      if (newline === -1) {
        this.hold(rest);
        return;
      }
      this.pieces.push(rest.slice(0, newline));
      rest = rest.slice(newline + 1);
      this.takeLine(this.pieces.splice(0).join(""));
      this.held = 0;
    }
  }

  private hold(piece: string): void {
    this.held += piece.length;
    this.pieces.push(piece);
    if (this.held <= this.limit) return;
    this.flooded = true;
    this.pieces.length = 0;
    this.flood(new LineFloodError(this.limit));
  }

  private takeLine(line: string): void {
    if (line.trim() === "") return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    this.take(message);
  }
}

export function encodeLine(message: unknown): string {
  const whole = JSON.stringify(message, (_key, value: unknown) =>
    typeof value === "string" ? wellFormed(value) : value,
  );
  return `${whole}\n`;
}

export function wellFormed(text: string): string {
  return text.replace(halfOfAPair, "\ufffd");
}

export class RequestPeer {
  private readonly waiting = new Map<RequestId, WaitingRequest>();
  private closed: Error | undefined;
  private nextId = 1;

  constructor(
    private readonly write: (message: unknown) => void,
    private readonly handlers: PeerHandlers,
  ) {}

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.closed !== undefined) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => this.settle(id)?.reject(new PeerSilentError(method)), timeoutMs);
      this.waiting.set(id, { method, resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed === undefined) this.write({ method, ...(params !== undefined && { params }) });
  }

  take(message: unknown): void {
    if (this.closed !== undefined || !isRecord(message)) return;
    const { id, method, params } = message;
    if (typeof method === "string") {
      if (isRequestId(id)) void this.answer(id, method, params);
      else this.handlers.noticed(method, params);
      return;
    }
    if (isRequestId(id)) this.resolve(id, message);
  }

  close(reason: Error): void {
    if (this.closed !== undefined) return;
    this.closed = reason;
    for (const id of [...this.waiting.keys()]) this.settle(id)?.reject(reason);
  }

  private async answer(id: RequestId, method: string, params: unknown): Promise<void> {
    const reply = await this.replyTo(method, params);
    if (this.closed === undefined) this.write({ id, ...reply });
  }

  private async replyTo(method: string, params: unknown): Promise<Record<string, unknown>> {
    try {
      const answer = this.handlers.asked(method, params);
      if (answer === undefined) return { error: { code: unknownMethod, message: notOffered } };
      return { result: await answer };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return { error: { code: failedRequest, message } };
    }
  }

  private resolve(id: RequestId, message: Record<string, unknown>): void {
    const request = this.settle(id);
    if (request === undefined) return;
    if (message.error === undefined || message.error === null) request.resolve(message.result);
    else request.reject(new PeerRefusalError(request.method, refusalText(message.error)));
  }

  private settle(id: RequestId): WaitingRequest | undefined {
    const request = this.waiting.get(id);
    this.waiting.delete(id);
    clearTimeout(request?.timer);
    return request;
  }
}

interface WaitingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const maxLineChars = 32 * 1_048_576;
const unknownMethod = -32_601;
const failedRequest = -32_000;
const notOffered = "keywork does not offer this";
const halfOfAPair = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

function isRequestId(id: unknown): id is RequestId {
  return typeof id === "number" || typeof id === "string";
}

function refusalText(error: unknown): string {
  return isRecord(error) && typeof error.message === "string" ? error.message : "it refused";
}
