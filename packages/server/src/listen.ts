import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { SessionHost } from "./host.ts";
import {
  createKeyworkServer,
  defaultPort,
  faultWords,
  noticeOf,
  type ServerOptions,
} from "./server.ts";

export const loopback = "127.0.0.1";

export interface ListenOptions extends Omit<ServerOptions, "url"> {
  port?: number | undefined;
}

export interface ListeningServer {
  url: string;
  port: number;
  rehost(host: SessionHost): Promise<void>;
  close(): Promise<void>;
}

export async function listen(options: ListenOptions): Promise<ListeningServer> {
  const requested = options.port ?? defaultPort;
  const bound = createServer();
  const port = await bind(bound, requested);
  const url = `http://${loopback}:${port}`;
  const server = createKeyworkServer({ ...options, url });
  const notice = noticeOf(options);
  bound.on("request", (incoming, outgoing) => {
    answer(server.fetch, url, incoming, outgoing).catch((cause: unknown) => {
      notice(`${incoming.method} ${incoming.url} broke off its answer: ${faultWords(cause)}`);
      outgoing.destroy();
    });
  });
  return {
    url,
    port,
    rehost: (host) => server.rehost(host),
    close: async () => {
      await server.close();
      bound.closeAllConnections();
      await new Promise<void>((resolve) => bound.close(() => resolve()));
    },
  };
}

function bind(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, loopback, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function answer(
  handle: (request: Request) => Promise<Response>,
  origin: string,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> {
  const disconnects = new AbortController();
  const leave = (): void => disconnects.abort();
  outgoing.once("close", leave);
  // Bun's node:http emits no "close" on the response when the client leaves; the socket does.
  incoming.socket.once("close", leave);
  try {
    const response = await handle(await toFetchRequest(incoming, origin, disconnects.signal));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body === null) {
      outgoing.end();
      return;
    }
    await pump(response.body, outgoing, disconnects.signal);
  } finally {
    incoming.socket.off("close", leave);
  }
}

async function toFetchRequest(
  incoming: IncomingMessage,
  origin: string,
  signal: AbortSignal,
): Promise<Request> {
  const method = incoming.method ?? "GET";
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(", "));
  }
  const body = await sentBody(incoming, method);
  return new Request(`${origin}${incoming.url ?? "/"}`, {
    method,
    headers,
    signal,
    ...(body !== null && { body }),
  });
}

async function sentBody(incoming: IncomingMessage, method: string): Promise<Buffer | null> {
  if (method === "GET" || method === "HEAD") return null;
  const bytes = await readAll(incoming);
  return bytes.byteLength === 0 ? null : bytes;
}

function readAll(incoming: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.once("end", () => resolve(Buffer.concat(chunks)));
    incoming.once("error", reject);
  });
}

async function pump(
  body: ReadableStream<Uint8Array>,
  outgoing: ServerResponse,
  disconnected: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const cancel = (): void => {
    reader.cancel().catch(() => undefined);
  };
  disconnected.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      outgoing.write(value);
    }
  } finally {
    disconnected.removeEventListener("abort", cancel);
    outgoing.end();
  }
}
