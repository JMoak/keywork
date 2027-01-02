import { homedir } from "node:os";
import {
  type Agent,
  findProgram,
  isOutsideRegistration,
  type OutsideAgents,
  OutsideConversations,
  type OutsideDialect,
  type OutsideMode,
  type OutsidePlace,
  type OutsideProvider,
  OutsideReporter,
  type OutsideSeat,
  type OutsideTimes,
  outsideAgentLabel,
  outsideCannot,
  outsideDialects,
  outsideHistoryOf,
  outsideModeOf,
  outsideRefusal,
  outsideRegistration,
  outsideSessionOf,
  type ProgramCommand,
  type ProgramOrigin,
  type ProviderRegistration,
  type ResolutionFailure,
  readingShelf,
  recordOutsideMode,
  recordOutsideSession,
  type SessionStore,
  type Tool,
  type TurnDelegate,
} from "@keywork/engine";
import type { SessionInference } from "@keywork/server";
import type { ModelChoiceCheck } from "./serve-models.ts";

export interface OutsideHosting {
  readonly agents: OutsideAgents;
  registrations(): readonly ProviderRegistration[];
  turnsFor(seated: SeatedSession): TurnDelegate;
  askAside(sessionId: string, text: string): Promise<string>;
  modeProblem(agent: string, mode: string): Promise<string | undefined>;
  helpersOut(sessionId: string): number;
  stopHelpers(sessionId: string): Promise<boolean>;
  release(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

export interface OutsideHostingOptions {
  env: NodeJS.ProcessEnv;
  notice(text: string): void;
  home?: string | undefined;
  /** The folder that holds what each program last said of itself. Without it nothing is kept. */
  readings?: string | undefined;
  dialects?: readonly OutsideDialect[] | undefined;
  times?: Partial<OutsideTimes> | undefined;
}

export interface SeatedSession {
  provider: OutsideProvider;
  place: OutsidePlace;
  tools: readonly Tool[];
  refused?: string | undefined;
  sessionId(): string | undefined;
  store(): SessionStore | undefined;
  agent(): Agent | undefined;
  instructions(): Promise<string>;
  notes(): string;
  learn(): Promise<void>;
  goOn?(why: string, origin: ProgramOrigin, stillUnheard: () => boolean): Promise<void>;
}

export function outsideHosting(options: OutsideHostingOptions): OutsideHosting {
  const { env, notice, dialects = outsideDialects } = options;
  const find = ({ program }: OutsideDialect): ProgramCommand | undefined =>
    findProgram(program, env);
  const reporter = new OutsideReporter({
    dialects,
    cwd: options.home ?? homedir(),
    find,
    notice,
    shelf: options.readings === undefined ? undefined : readingShelf(options.readings),
  });
  const conversations = new OutsideConversations({
    notice,
    planRead: (agent, plan) => reporter.pushed(agent, plan),
    limitEnd: (agent, said) => reporter.limitEnd(agent, said),
    times: options.times,
  });
  return {
    agents: reporter,
    registrations: () =>
      dialects
        .filter((dialect) => find(dialect) !== undefined)
        .map(({ id, label, program }) =>
          outsideRegistration({ id, label, program, models: () => reporter.modelsOf(id) }),
        ),
    turnsFor: (seated) => async (turn) => {
      const { provider, goOn } = seated;
      if (seated.refused !== undefined) {
        throw new Error(outsideCannot(provider.label, seated.refused));
      }
      const dialect = dialects.find(({ id }) => id === provider.name);
      const store = seated.store();
      if (dialect === undefined || store === undefined) {
        throw new Error(outsideCannot(provider.label, "and this conversation cannot reach it"));
      }
      const effort = () => effortFor(reporter, provider, seated.agent()?.effort());
      const seat: OutsideSeat = {
        sessionId: store.header.id,
        dialect,
        place: seated.place,
        command: () => find(dialect),
        settings: async () => ({
          model: provider.modelId,
          effort: effort(),
          mode: outsideModeOf(store, dialect.id),
        }),
        instructions: () => seated.instructions(),
        notes: async () => seated.notes(),
        earlier: () => outsideHistoryOf(store),
        tools: () => seated.tools,
        remembered: () => outsideSessionOf(store, dialect.id),
        remember: (session) => recordOutsideSession(store, { agent: dialect.id, session }),
        learn: () => seated.learn(),
        modeMoved: (mode) => recordOutsideMode(store, { agent: dialect.id, mode }),
        ...(goOn !== undefined && {
          goOn: (why, stillUnheard) =>
            goOn(why, { kind: "program", agent: dialect.id }, stillUnheard),
        }),
      };
      return conversations.turnsFor(seat)(turn);
    },
    askAside: (sessionId, text) => conversations.askAside(sessionId, text),
    modeProblem: async (agent, mode) => {
      if (!dialects.some(({ id }) => id === agent)) return takesNoMode;
      const modes = await reporter.modesOf(agent);
      return modes.some(({ id }) => id === mode) ? undefined : modeUnknown(agent, mode, modes);
    },
    helpersOut: (sessionId) => conversations.helpersOut(sessionId),
    stopHelpers: (sessionId) => conversations.stopHelpers(sessionId),
    release: (sessionId) => conversations.release(sessionId),
    close: () => conversations.close(),
  };
}

export const takesNoMode =
  "This works through no agent program, and only such a program has modes to choose from.";

export const outsideNeedsTrust = "so it works only in a folder you have trusted";

export const outsideNeedsHost =
  "which runs on this machine and cannot be kept inside a sealed workshop";

export const outsideNeverCampaigns = "so it cannot work in a campaign";

export function withoutOutside(inference: SessionInference, because: string): SessionInference {
  return {
    ...inference,
    bind: (reference) => {
      const bound = inference.bind(reference);
      if (!bound.ok || !isOutsideRegistration(bound.binding.registration)) return bound;
      const { registration, reference: chosen } = bound.binding;
      return { ok: false, failure: outsideRefusal(registration, chosen, because) };
    },
  };
}

export function choicesWithoutOutside(
  check: ModelChoiceCheck,
  registrations: () => readonly ProviderRegistration[],
  because: string,
): ModelChoiceCheck {
  const refusalOf: ModelChoiceCheck["refusalOf"] = (modelClass, reference) => {
    const registration = registrations().find(({ name }) => name === reference.provider);
    return registration !== undefined && isOutsideRegistration(registration)
      ? outsideRefusal(registration, reference, because)
      : check.refusalOf(modelClass, reference);
  };
  return {
    refusalOf,
    usableFor: (modelClass, reported) =>
      check
        .usableFor(modelClass, reported)
        .filter((reference) => refusalOf(modelClass, reference) === undefined),
  };
}

/**
 * Why work on an agent program's model has to wait, when that model cannot be bound. Undefined for
 * every other model. A plan the keeper already pays for never gives way to one paid by the token.
 */
export function outsideWaits(
  provider: string,
  failure: Pick<ResolutionFailure, "code" | "message">,
): string | undefined {
  const label = outsideAgentLabel(provider);
  if (label === undefined) return undefined;
  if (failure.code !== "unknown-provider") return failure.message;
  return `This conversation works through ${label}, which is not on this machine now. It goes on when ${label} is back, or when you choose another model for it.`;
}

function modeUnknown(agent: string, mode: string, modes: readonly OutsideMode[]): string {
  const label = outsideAgentLabel(agent) ?? agent;
  if (modes.length === 0) return `${label} did not say which modes it has, so none can be chosen.`;
  return `${label} has no mode "${mode}" here. It has: ${modes.map(({ id }) => id).join(", ")}.`;
}

function effortFor(
  reporter: OutsideReporter,
  { name, modelId }: OutsideProvider,
  wanted: string | undefined,
): string | undefined {
  const model = reporter.modelsOf(name).find(({ id }) => id === modelId);
  if (model === undefined || wanted === undefined) return wanted;
  return model.efforts.includes(wanted) ? wanted : undefined;
}
