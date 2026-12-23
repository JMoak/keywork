import type { DelegatedTurn } from "../agent.ts";
import { type EngineEvents, EventBus } from "../bus.ts";

export function asideTurn(
  text: string,
  signal: AbortSignal,
  notice: (text: string) => void,
): DelegatedTurn {
  const bus = new EventBus<EngineEvents>();
  bus.on("extension.notice", ({ message }) => notice(message));
  return {
    userText: text,
    images: [],
    signal,
    bus,
    checkpoint: async () => undefined,
    permit: async () => ({ allowed: false, told: wordsOnly }),
    run: async ({ callId }) => ({ callId, output: wordsOnly, isError: true }),
    finish: async (outcome) => outcome,
    keep: async () => undefined,
    makeWayWith: () => undefined,
  };
}

const wordsOnly =
  "refused: this question is answered in words alone, so nothing may be done for it";
