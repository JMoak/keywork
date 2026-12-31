import { isLoopbackEndpoint } from "../../inference/references.ts";
import type { FetchLike } from "../../providers/transport.ts";

export interface HttpReply {
  status: number;
  ok: boolean;
  body: unknown;
  text: string;
}

export interface ProbeHttp {
  get(url: string): Promise<HttpReply>;
  post(url: string, body: unknown, timeoutMs?: number): Promise<HttpReply>;
}

export interface ProbeHttpOptions {
  fetchFn?: FetchLike | undefined;
  timeoutMs?: number | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
}

export const defaultProbeTimeoutMs = 5_000;

export class EndpointUnreachableError extends Error {
  readonly transient = true;

  constructor(
    readonly url: string,
    detail: string,
    readonly timedOut = false,
  ) {
    super(`${url} is unreachable: ${detail}`);
    this.name = "EndpointUnreachableError";
  }
}

export class DiscoveryReadError extends Error {
  readonly state: "saturated" | "down";

  constructor(route: string, status: number) {
    super(`${route} answered HTTP ${status} during model discovery`);
    this.name = "DiscoveryReadError";
    this.state = status === 429 || status === 503 ? "saturated" : "down";
  }
}

export function probeHttp(options: ProbeHttpOptions = {}): ProbeHttp {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? defaultProbeTimeoutMs;
  const headers = options.headers ?? {};
  const send = (url: string, init: RequestInit, waitMs = timeoutMs) =>
    exchange(fetchFn, url, {
      ...init,
      ...(isLoopbackEndpoint(url) && { redirect: "error" }),
      signal: AbortSignal.timeout(waitMs),
    });
  return {
    get: (url) => send(url, { method: "GET", headers: { ...headers } }),
    post: (url, body, waitMs) =>
      send(
        url,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        },
        waitMs,
      ),
  };
}

export function sharingReplies(http: ProbeHttp): ProbeHttp {
  const replies = new Map<string, Promise<HttpReply>>();
  return {
    get: (url) => {
      const asked = replies.get(url) ?? http.get(url);
      replies.set(url, asked);
      return asked;
    },
    post: (url, body, waitMs) => http.post(url, body, waitMs),
  };
}

export function discoveryReads(root: string, http: ProbeHttp): ProbeHttp {
  const shared = sharingReplies(http);
  return {
    ...shared,
    get: async (url) => {
      const reply = await shared.get(url);
      const { status } = reply;
      if (status === 408 || status === 425 || status === 429 || (status >= 500 && status !== 501)) {
        const route = url.slice(root.length).split("?")[0] ?? "/";
        throw new DiscoveryReadError(route, status);
      }
      return reply;
    },
  };
}

export function serverRootOf(endpoint: string): string {
  return endpoint.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function joinUrl(root: string, path: string): string {
  return `${root.replace(/\/+$/, "")}${path}`;
}

async function exchange(fetchFn: FetchLike, url: string, init: RequestInit): Promise<HttpReply> {
  let response: Response;
  let text: string;
  try {
    response = await fetchFn(url, init);
    text = await response.text();
  } catch (cause) {
    const timedOut = cause instanceof Error && cause.name === "TimeoutError";
    throw new EndpointUnreachableError(url, messageOf(cause), timedOut);
  }
  return { status: response.status, ok: response.ok, body: parsedJson(text), text };
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
