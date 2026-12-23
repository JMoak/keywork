import type {
  CreatureChanged,
  CreatureDeliveryChange,
  CreatureHandoffChange,
  CreatureLedgerChange,
  CreaturePromises,
  CreatureSceneChange,
  CreatureTalking,
  CreatureWorksiteChange,
  EngineEvents,
  EventBus,
  FeedChange,
  HonourChange,
  NotificationEvents,
  RoutineChecked,
  RoutineFinished,
  RoutineFired,
  RoutineNeedsYou,
  ShowArranged,
  ShowChanged,
  ShowProposed,
  ShowReady,
  ShowSettled,
  WorkshopChange,
  WorkshopRaise,
} from "@keywork/engine";
import { toError } from "@keywork/shared";
import type { ChangesUpdate } from "./changes.ts";
import type { SessionSettlement, SessionState } from "./host.ts";
import type {
  MeshGrantChange,
  MeshListenerChange,
  MeshPairChange,
  MeshPairingChange,
  MeshPeersChange,
  MeshRevocationChange,
  MeshWalk,
} from "./mesh-events.ts";
import type { SurfaceKind } from "./routes/answers.ts";
import type { InboxTally } from "./routes/memory.ts";
import type { ModelWaitChange } from "./routes/model-waits.ts";
import type { TreeChange } from "./routes/tree.ts";
import type { WorkspaceChanged } from "./workspace-watch.ts";

export type EngineEventType = keyof EngineEvents;

export interface ModelsChanged {
  node: string;
  reason: "probe" | "manifest" | "health" | "connections" | "agents";
}

export interface ServerEvents extends NotificationEvents {
  "memory.inbox": InboxTally;
  "session.state": SessionState;
  "surface.changed": { kind: SurfaceKind };
  "session.tree": TreeChange;
  "changes.updated": ChangesUpdate;
  "session.removed": { sessionId: string };
  "session.restored": { sessionId: string };
  "session.settled": SessionSettlement;
  "creature.changed": CreatureChanged;
  "creature.handoff": CreatureHandoffChange;
  "creature.ledger": CreatureLedgerChange;
  "creature.deliveries": CreatureDeliveryChange;
  "feed.item": FeedChange;
  "creature.worksites": CreatureWorksiteChange;
  "creature.honours": HonourChange;
  "creature.scenes": CreatureSceneChange;
  "creature.promises": CreaturePromises;
  "creature.talking": CreatureTalking;
  "model.wait": ModelWaitChange;
  "routine.fired": RoutineFired;
  "routine.finished": RoutineFinished;
  "routine.needs": RoutineNeedsYou;
  "routine.checked": RoutineChecked;
  "workshop.changed": WorkshopChange;
  "workshop.raising": WorkshopRaise;
  "models.changed": ModelsChanged;
  "jobs.changed": Record<string, never>;
  "mesh.listener": MeshListenerChange;
  "mesh.pairing": MeshPairingChange;
  "mesh.pair": MeshPairChange;
  "mesh.grant": MeshGrantChange;
  "mesh.revocation": MeshRevocationChange;
  "mesh.walked": MeshWalk;
  "mesh.peers": MeshPeersChange;
  "show.proposed": ShowProposed;
  "show.changed": ShowChanged;
  "show.settled": ShowSettled;
  "show.arranged": ShowArranged;
  "show.ready": ShowReady;
  "workspace.changed": WorkspaceChanged;
}

export const serverEventTypes = [
  "memory.inbox",
  "session.state",
  "surface.changed",
  "session.tree",
  "changes.updated",
  "session.removed",
  "session.restored",
  "session.settled",
  "creature.changed",
  "creature.handoff",
  "creature.ledger",
  "creature.deliveries",
  "feed.item",
  "creature.worksites",
  "creature.honours",
  "creature.scenes",
  "creature.promises",
  "creature.talking",
  "model.wait",
  "routine.fired",
  "routine.finished",
  "routine.needs",
  "routine.checked",
  "workshop.changed",
  "workshop.raising",
  "models.changed",
  "jobs.changed",
  "mesh.listener",
  "mesh.pairing",
  "mesh.pair",
  "mesh.grant",
  "mesh.revocation",
  "mesh.walked",
  "mesh.peers",
  "show.proposed",
  "show.changed",
  "show.settled",
  "show.arranged",
  "show.ready",
  "workspace.changed",
  "notifications.notice",
  "notifications.quiet",
  "notifications.digest",
  "notifications.settings",
] as const satisfies readonly (keyof ServerEvents)[];

export type ServerEventType = (typeof serverEventTypes)[number];

type UnlistedServerEventType = Exclude<keyof ServerEvents, ServerEventType>;

export const serverVocabularyIsComplete: [UnlistedServerEventType] extends [never] ? true : never =
  true;

export type WireEvents = EngineEvents & ServerEvents;

export type WireEventType = keyof WireEvents;

export type WirePayload<Type extends WireEventType> = WireEvents[Type];

export interface BusEnvelope {
  id: number;
  ts: string;
  sessionId: string;
  type: WireEventType;
  payload: unknown;
}

export const engineEventTypes = [
  "turn.started",
  "turn.delta",
  "turn.completed",
  "turn.interrupted",
  "turn.waiting",
  "turn.resumed",
  "queue.changed",
  "tool.started",
  "tool.output",
  "tool.finished",
  "gate.ask",
  "gate.permission",
  "gate.preset",
  "session.mode",
  "context.injected",
  "memory.decided",
  "model.fallback",
  "child.started",
  "child.finished",
  "diagnostics.published",
  "shell.reset",
  "extension.notice",
  "engine.error",
] as const satisfies readonly EngineEventType[];

type UnlistedEventType = Exclude<EngineEventType, (typeof engineEventTypes)[number]>;

export const vocabularyIsComplete: [UnlistedEventType] extends [never] ? true : never = true;

export type EnvelopeListener = (envelope: BusEnvelope) => void;

export interface EventLogOptions {
  capacity?: number;
  now?: () => Date;
  notice?: (line: string) => void;
}

export class EventLog {
  private readonly retained: BusEnvelope[] = [];
  private readonly listeners = new Set<EnvelopeListener>();
  private readonly capacity: number;
  private readonly now: () => Date;
  private readonly notice: (line: string) => void;
  private nextId = 1;

  constructor(options: EventLogOptions = {}) {
    this.capacity = options.capacity ?? 1000;
    this.now = options.now ?? (() => new Date());
    this.notice = options.notice ?? ((line) => process.stderr.write(`${line}\n`));
  }

  record<Type extends WireEventType>(
    sessionId: string,
    type: Type,
    payload: WirePayload<Type>,
  ): BusEnvelope {
    const envelope: BusEnvelope = {
      id: this.nextId++,
      ts: this.now().toISOString(),
      sessionId,
      type,
      payload,
    };
    this.retained.push(envelope);
    if (this.retained.length > this.capacity) this.retained.shift();
    for (const listener of [...this.listeners]) this.deliver(envelope, listener);
    return envelope;
  }

  attach(bus: EventBus<EngineEvents>, sessionId: string): () => void {
    const detachers = engineEventTypes.map((type) =>
      bus.on(type, (payload) => this.record(sessionId, type, payload)),
    );
    return () => {
      for (const detach of detachers) detach();
    };
  }

  since(lastId: number): readonly BusEnvelope[] {
    return this.retained.filter((envelope) => envelope.id > lastId);
  }

  oldestRetainedId(): number | undefined {
    return this.retained[0]?.id;
  }

  latestId(): number {
    return this.nextId - 1;
  }

  subscribe(listener: EnvelopeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private deliver(envelope: BusEnvelope, listener: EnvelopeListener): void {
    try {
      listener(envelope);
    } catch (cause) {
      this.notice(`a follower of ${envelope.type} failed: ${toError(cause).message}`);
    }
  }
}
