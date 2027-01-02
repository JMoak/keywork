import type { Message } from "../messages.ts";
import { summaryWithoutSkills } from "../session/compaction.ts";
import { contextEntriesFor, isMemoryFlushEntry, type SessionEntry } from "../session/entries.ts";
import type { SessionStore } from "../session/store.ts";

export const outsideSessionType = "keywork.outside-session";

export interface OutsideSession {
  readonly agent: string;
  readonly session: string;
  readonly own: string;
  readonly cwd: string;
  readonly at: string;
}

export async function recordOutsideSession(
  store: SessionStore,
  { agent, session }: Pick<OutsideSession, "agent" | "session">,
  now = new Date(),
): Promise<void> {
  const { id: own, cwd } = store.header;
  await store.appendCustom(outsideSessionType, {
    agent,
    session,
    own,
    cwd,
    at: now.toISOString(),
  } satisfies OutsideSession);
}

export function outsideSessionOf(store: SessionStore, agent: string): string | undefined {
  const path = store.activePath();
  const entry = path.findLast((each) => heldSession(each) !== undefined);
  const held = entry === undefined ? undefined : heldSession(entry);
  if (entry === undefined || held === undefined) return undefined;
  if (held.agent !== agent || held.own !== store.header.id) return undefined;
  const entries = store.entries();
  const since = entries.slice(entries.findIndex(({ id }) => id === entry.id) + 1);
  const onPath = new Set(path.map(({ id }) => id));
  return since.some((each) => partsTheTwo(each, agent, onPath)) ? undefined : held.session;
}

export type EarlierMessage = Message | { role: "summary"; text: string };

export function outsideHistoryOf(store: SessionStore): EarlierMessage[] {
  const path = store.activePath();
  const flushes = flushEntries(path);
  const history: EarlierMessage[] = [];
  for (const entry of contextEntriesFor(path)) {
    if (entry.type === "message" && !flushes.has(entry.id)) history.push(entry.message);
    if (entry.type === "compaction")
      history.push({ role: "summary", text: summaryWithoutSkills(entry) });
    if (entry.type === "branch_summary") history.push({ role: "summary", text: entry.summary });
  }
  return history;
}

function flushEntries(path: readonly SessionEntry[]): Set<string> {
  const entries = new Set<string>();
  let awaitingReply = false;
  for (const entry of path) {
    if (isMemoryFlushEntry(entry)) {
      entries.add(entry.id);
      awaitingReply = true;
    } else if (entry.type === "custom_message") {
      awaitingReply = false;
    } else if (entry.type === "message") {
      if (awaitingReply && entry.message.role === "assistant") entries.add(entry.id);
      awaitingReply = false;
    }
  }
  return entries;
}

function heldSession(entry: SessionEntry): OutsideSession | undefined {
  if (entry.type !== "custom" || entry.customType !== outsideSessionType) return undefined;
  const { agent, session, own, cwd, at } = (entry.data ?? {}) as Partial<OutsideSession>;
  const whole = [agent, session, own, cwd, at].every((field) => typeof field === "string");
  return whole ? (entry.data as OutsideSession) : undefined;
}

function partsTheTwo(entry: SessionEntry, agent: string, onPath: ReadonlySet<string>): boolean {
  switch (entry.type) {
    case "message":
      return !onPath.has(entry.id);
    case "model_change":
      return onPath.has(entry.id) && entry.provider !== agent;
    case "context_edit":
    case "compaction":
      return onPath.has(entry.id);
    default:
      return false;
  }
}
