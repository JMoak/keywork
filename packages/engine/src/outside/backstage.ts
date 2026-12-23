import type { DelegatedTurn } from "../agent.ts";
import { type EngineEvents, EventBus } from "../bus.ts";

/**
 * What a helper still at work can reach once the reply that sent it is over: the keeper's gate and
 * the record, through the latest turn. Its steps are its own, so none is written into the
 * conversation.
 */
export function betweenTurns(latest: () => DelegatedTurn): DelegatedTurn {
  const bus = new EventBus<EngineEvents>();
  for (const type of toldAnyway) bus.on(type, (payload) => latest().bus.emit(type, payload));
  return {
    userText: "",
    images: [],
    signal: new AbortController().signal,
    bus,
    checkpoint: async () => undefined,
    permit: (asked, signal) => latest().permit(asked, signal),
    run: (call, signal) => latest().run(call, signal),
    finish: async (outcome) => outcome,
    keep: async () => undefined,
    makeWayWith: () => undefined,
  };
}

const toldAnyway = [
  "child.started",
  "child.finished",
  "gate.permission",
  "extension.notice",
] as const;
