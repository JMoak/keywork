import type { Usage } from "../messages.ts";
import { ReplyWatch } from "../models/ledger/measured.ts";
import {
  assertRequestControls,
  type Provider,
  type ProviderRequest,
  type ProviderRequestSupport,
  type ProviderResponseReceipt,
  type TurnDelta,
} from "../provider.ts";
import { ChatStream } from "./chat-stream.ts";
import { toChatRequest } from "./chat-wire.ts";
import { ProviderEmptyStreamError, ProviderStreamError } from "./errors.ts";
import { cachesAsAnthropic, withCacheBreakpoints } from "./openrouter-cache.ts";
import { boundedOpenRouterBody, openRouterRequestSupport } from "./openrouter-limits.ts";
import { type AuthHeaders, bearerHeaders, type FetchLike, postForStream } from "./transport.ts";

export interface OpenAiCompatibleOptions {
  name: string;
  baseUrl: string;
  model: string;
  apiKey?: string | undefined;
  authHeaders?: AuthHeaders | undefined;
  extraHeaders?: Readonly<Record<string, string>> | undefined;
  extraBody?: Readonly<Record<string, unknown>> | undefined;
  fetchFn?: FetchLike | undefined;
}

export class OpenAiCompatibleProvider implements Provider {
  readonly name: string;
  readonly modelId: string;
  readonly requestSupport: ProviderRequestSupport | undefined;
  private readonly baseUrl: string;
  private readonly authHeaders: AuthHeaders;
  private readonly extraHeaders: Readonly<Record<string, string>>;
  private readonly extraBody: Readonly<Record<string, unknown>>;
  private readonly fetchFn: FetchLike;
  private readonly marksCacheBreakpoints: boolean;

  constructor(options: OpenAiCompatibleOptions) {
    this.name = options.name;
    this.modelId = options.model;
    this.requestSupport = openRouterRequestSupport(options.baseUrl);
    this.marksCacheBreakpoints = cachesAsAnthropic(options.baseUrl, options.model);
    this.baseUrl = options.baseUrl;
    this.authHeaders = options.authHeaders ?? bearerHeaders(options.apiKey);
    this.extraHeaders = options.extraHeaders ?? {};
    this.extraBody = options.extraBody ?? {};
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async *stream(request: ProviderRequest): AsyncIterable<TurnDelta> {
    assertRequestControls(this, request);
    const watch = new ReplyWatch(request.onUsage);
    const chat = toChatRequest(request, this.modelId);
    const wire = boundedOpenRouterBody(
      this.name,
      this.modelId,
      request,
      this.marksCacheBreakpoints ? withCacheBreakpoints(chat) : chat,
      this.extraBody,
    );
    const receipt: ProviderResponseReceipt | undefined =
      request.maxOutputTokens !== undefined || request.onResponse !== undefined
        ? { usageReported: false, requestedModel: this.modelId }
        : undefined;
    const body = await postForStream(this.name, this.fetchFn, {
      url: `${this.baseUrl}/chat/completions`,
      headers: {
        "content-type": "application/json",
        ...(await this.authHeaders()),
        ...this.extraHeaders,
      },
      body: JSON.stringify(wire),
      signal: request.signal,
      singleAttempt: request.retry === "never",
      onHeaders: (headers) => {
        const requestId = headers.get("x-request-id");
        if (receipt !== undefined && requestId !== null) {
          receipt.requestId = requestId;
          request.onResponse?.({ ...receipt });
        }
      },
    });
    yield* assembleTurn(this.name, body, watch, request, receipt);
  }
}

interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
  cost?: number;
}

interface StreamEvent {
  id?: string;
  model?: string;
  provider?: string;
  error?: { message?: string } | string;
  choices?: { delta?: WireDelta; finish_reason?: string | null }[];
  usage?: WireUsage | null;
}

interface WireDelta {
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
}

async function* assembleTurn(
  provider: string,
  body: ReadableStream<Uint8Array>,
  watch: ReplyWatch,
  { newChatCallId, onResponse }: ProviderRequest,
  receipt?: ProviderResponseReceipt,
): AsyncGenerator<TurnDelta> {
  const stream = new ChatStream(provider, newChatCallId);
  const turn = new TurnAssembly(provider, watch, stream);
  for await (const raw of stream.events(body)) {
    const event = raw as StreamEvent;
    if (receipt !== undefined) updateReceipt(receipt, event, onResponse);
    yield* turn.absorb(event);
  }
  yield* turn.finish(receipt);
}

class TurnAssembly {
  private usage: Usage | undefined;
  private answered = false;

  constructor(
    private readonly provider: string,
    private readonly watch: ReplyWatch,
    private readonly stream: ChatStream,
  ) {}

  *absorb(event: StreamEvent): Generator<TurnDelta> {
    if (event.error != null) {
      throw new ProviderStreamError(this.provider, describeErrorEvent(event.error));
    }
    if (event.usage != null) {
      this.usage = usageFromWire(event.usage);
      this.watch.usageKnown(this.usage);
    }
    const choice = event.choices?.[0];
    yield* this.absorbDelta(choice?.delta);
    if (this.stream.collectTools(choice)) {
      this.watch.firstToken();
      this.answered = true;
    }
  }

  *finish(receipt: ProviderResponseReceipt | undefined): Generator<TurnDelta> {
    if (this.endedEmpty()) throw new ProviderEmptyStreamError(this.provider);
    for (const call of this.stream.completedTools()) yield { type: "tool-call", call };
    yield {
      type: "done",
      usage: this.watch.finished(this.usage ?? { inputTokens: 0, outputTokens: 0 }),
      ...(receipt !== undefined && { receipt: { ...receipt } }),
    };
  }

  private *absorbDelta(delta: WireDelta | undefined): Generator<TurnDelta> {
    const reasoning = reasoningOf(delta);
    if (reasoning !== undefined) {
      this.watch.firstToken();
      yield { type: "visible-thinking", text: reasoning };
    }
    if (typeof delta?.content === "string" && delta.content !== "") {
      this.watch.firstToken();
      this.answered = true;
      yield { type: "text", text: delta.content };
    }
  }

  private endedEmpty(): boolean {
    return !this.stream.finished && !this.answered && this.usage === undefined;
  }
}

const reasoningAliases = ["reasoning", "reasoning_content"] as const;

function reasoningOf(delta: WireDelta | undefined): string | undefined {
  return reasoningAliases
    .map((alias) => delta?.[alias])
    .find((text): text is string => typeof text === "string" && text !== "");
}

function updateReceipt(
  receipt: ProviderResponseReceipt,
  event: StreamEvent,
  onResponse: ProviderRequest["onResponse"],
): void {
  const updated: ProviderResponseReceipt = {
    ...receipt,
    ...(typeof event.id === "string" && { responseId: event.id }),
    ...(typeof event.model === "string" && { servedModel: event.model }),
    ...(typeof event.provider === "string" && { servedProvider: event.provider }),
    ...(typeof event.usage?.cost === "number" &&
      Number.isFinite(event.usage.cost) &&
      event.usage.cost >= 0 && { costUsd: event.usage.cost }),
    ...(typeof event.choices?.[0]?.finish_reason === "string" && {
      finishReason: event.choices[0].finish_reason,
    }),
    ...(event.usage !== undefined &&
      event.usage !== null && {
        usageReported: completeUsage(event.usage),
      }),
  };
  if (JSON.stringify(updated) === JSON.stringify(receipt)) return;
  Object.assign(receipt, updated);
  onResponse?.({ ...receipt });
}

function usageFromWire(wire: WireUsage): Usage {
  const cachedTokens = wire.prompt_tokens_details?.cached_tokens ?? 0;
  const writtenTokens = wire.prompt_tokens_details?.cache_write_tokens ?? 0;
  return {
    inputTokens: Math.max(0, (wire.prompt_tokens ?? 0) - cachedTokens - writtenTokens),
    outputTokens: wire.completion_tokens ?? 0,
    ...(cachedTokens > 0 && { cacheReadInputTokens: cachedTokens }),
    ...(writtenTokens > 0 && { cacheCreationInputTokens: writtenTokens }),
    ...(typeof wire.cost === "number" &&
      Number.isFinite(wire.cost) &&
      wire.cost >= 0 && { costUsd: wire.cost }),
  };
}

function validCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function completeUsage(usage: WireUsage): boolean {
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const written = usage.prompt_tokens_details?.cache_write_tokens ?? 0;
  return (
    validCount(usage.prompt_tokens) &&
    validCount(usage.completion_tokens) &&
    validCount(cached) &&
    validCount(written) &&
    cached + written <= (usage.prompt_tokens ?? 0)
  );
}

function describeErrorEvent(error: NonNullable<StreamEvent["error"]>): string {
  if (typeof error === "string") return error;
  return error.message ?? JSON.stringify(error);
}
