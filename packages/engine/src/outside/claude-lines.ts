import { type Fields, fieldsOf, textIn } from "./fields.ts";
import { type PeerAnswer, RequestPeer } from "./lines.ts";

export interface ControlHandlers {
  heard(message: Fields): void;
  asked(subtype: string, request: Fields, withdrawn: AbortSignal): PeerAnswer;
}

export class ControlPeer {
  private readonly peer: RequestPeer;
  private readonly open = new Map<unknown, AbortController>();

  constructor(
    private readonly send: (line: Fields) => void,
    private readonly handlers: ControlHandlers,
  ) {
    this.peer = new RequestPeer((message) => this.write(fieldsOf(message)), {
      noticed: () => undefined,
      asked: (subtype, params) => {
        const { request, withdrawn } = params as Taken;
        return handlers.asked(subtype, fieldsOf(request), withdrawn);
      },
    });
  }

  request(subtype: string, request: Fields, timeoutMs?: number): Promise<unknown> {
    return this.peer.request(subtype, request, timeoutMs);
  }

  close(reason: Error): void {
    this.peer.close(reason);
  }

  take(message: unknown): void {
    const line = fieldsOf(message);
    switch (line.type) {
      case "control_request": {
        const open = new AbortController();
        this.open.set(line.request_id, open);
        this.peer.take({
          id: line.request_id,
          method: textIn(fieldsOf(line.request), "subtype") ?? "",
          params: { request: line.request, withdrawn: open.signal } satisfies Taken,
        });
        return;
      }
      case "control_response":
        this.peer.take(answerIn(fieldsOf(line.response)));
        return;
      case "control_cancel_request":
        this.open.get(line.request_id)?.abort();
        return;
      default:
        this.handlers.heard(line);
    }
  }

  private write({ id, method, params, result, error }: Fields): void {
    if (typeof method === "string") {
      const request = { ...fieldsOf(params), subtype: method };
      this.send({ type: "control_request", request_id: `${ours}${id}`, request });
      return;
    }
    const asked = this.open.get(id);
    this.open.delete(id);
    if (asked?.signal.aborted === true) return;
    const answer =
      error === undefined
        ? { subtype: "success", request_id: id, response: result ?? {} }
        : { subtype: "error", request_id: id, error: textIn(fieldsOf(error), "message") };
    this.send({ type: "control_response", response: answer });
  }
}

interface Taken {
  readonly request: unknown;
  readonly withdrawn: AbortSignal;
}

const ours = "keywork-";

function answerIn(response: Fields): Fields {
  const id = Number((textIn(response, "request_id") ?? "").slice(ours.length));
  if (response.subtype !== "error") return { id, result: response.response ?? {} };
  return { id, error: { message: textIn(response, "error") ?? "it refused" } };
}
