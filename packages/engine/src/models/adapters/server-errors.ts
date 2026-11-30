import {
  fewWords,
  ProviderEmptyStreamError,
  ProviderHttpError,
  ProviderStreamError,
  replyWords,
} from "../../providers/errors.ts";
import type { TimedAsk } from "../health/timeouts.ts";

export class ServerRefusalError extends ProviderHttpError {
  constructor(refused: ProviderHttpError, asked: TimedAsk) {
    super(asked.server, refused.status, refused.body, refused.retryAfter);
    this.name = "ServerRefusalError";
    this.message = refusalSentence(asked, refused.status, refused.body);
  }
}

export class ServerUnreachableError extends Error {
  readonly transient = true;

  constructor({ server, model }: TimedAsk, cause: unknown) {
    super(
      `${server} could not be reached when asked for a reply from ${model}; check that its machine and model server are on.`,
      { cause },
    );
    this.name = "ServerUnreachableError";
  }
}

export class ReplyCutError extends Error {
  readonly transient = true;

  constructor({ server, model }: TimedAsk, cause: unknown) {
    super(
      `${server} stopped sending ${model}'s reply partway, so the turn stopped there; send the message again to carry on.`,
      { cause },
    );
    this.name = "ReplyCutError";
  }
}

export class EmptyReplyError extends ProviderEmptyStreamError {
  constructor({ server, model }: TimedAsk) {
    super(server);
    this.name = "EmptyReplyError";
    this.message = `${server} ended ${model}'s reply before it said anything, so the turn stopped; send the message again.`;
  }
}

export class ReplyBrokenOffError extends ProviderStreamError {
  constructor({ server, model }: TimedAsk, said: string) {
    super(server, said);
    this.name = "ReplyBrokenOffError";
    this.message = `${server} broke off ${model}'s reply with an error ("${fewWords(said).replace(/\.$/, "")}"); send the message again to carry on.`;
  }
}

export function refusalSentence({ server, model }: TimedAsk, status: number, body: string): string {
  const words = replyWords(status, body).replace(/\.$/, "");
  const answered = `it answered ${status} "${words}"`;
  if (status === 401 || status === 403) {
    return `${server} refused the key when asked for a reply from ${model} (${answered}); give it the right key with keywork connect ${server}.`;
  }
  if (status === 404 || unknownModel.test(words)) {
    return `${server} has no model named ${model} (${answered}); choose one of the models it lists.`;
  }
  if (fullContext.test(words)) {
    return `${model} on ${server} has no room left in its context window for this conversation (${answered}); start a new conversation or let this one compact.`;
  }
  if (status === 429) {
    return `${server} is too busy to answer for ${model} right now (${answered}); wait a moment and send it again.`;
  }
  if (status >= 500) {
    return `${server} could not give a reply from ${model} (${answered}); check that its model server is running.`;
  }
  return `${server} turned down the request for a reply from ${model} (${answered}); its whole answer is in the engine's log.`;
}

const unknownModel =
  /model_not_found|no such model|unknown model|not a valid model|\bmodel\b.{0,100}?\b(?:does not exist|not found)\b/i;

const fullContext =
  /context_length_exceeded|context length|context window|maximum context|prompt is too long|too many tokens|exceeds the context/i;
