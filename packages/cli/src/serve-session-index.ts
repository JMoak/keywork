import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type CreatureSessionTag,
  childDirFor,
  childDirSuffix,
  conversationEndedOf,
  creatureTagOf,
  type EffortLevel,
  isEffortLevel,
  isMissingFileError,
  latestSessionTotals,
  type ModelReference,
  outsideModeOf,
  type SessionEntry,
  SessionStore,
} from "@keywork/engine";
import type { ChangesSummary } from "@keywork/server";
import { type ProjectThreadTag, projectThreadTag } from "./serve-visiting.ts";
import { sessionTitle } from "./sessions/store.ts";

export interface SessionFacts {
  id: string;
  parent?: string;
  directory: string;
  name?: string;
  title: string;
  createdAt: string;
  lastActivityAt: string;
  tag?: CreatureSessionTag;
  visiting?: ProjectThreadTag;
  ended: boolean;
  model?: ModelReference;
  effort?: EffortLevel;
  mode?: string;
  changes?: ChangesSummary;
}

export class SessionIndex {
  private readonly known = new Map<string, KnownFile>();

  constructor(
    private readonly dir: string,
    private readonly open: () => readonly SessionStore[] = () => [],
  ) {}

  async list(): Promise<SessionFacts[]> {
    const files = await sessionFilesUnder(this.dir);
    const open = new Map(this.open().map((store) => [store.file, store]));
    const facts: SessionFacts[] = [];
    for (let at = 0; at < files.length; at += filesAtOnce) {
      const batch = files.slice(at, at + filesAtOnce).filter((file) => !open.has(file));
      const read = await Promise.all(batch.map((file) => this.factsIn(file)));
      facts.push(...read.flatMap((found) => found ?? []));
    }
    const listed = new Set(files);
    for (const file of this.known.keys()) if (!listed.has(file)) this.known.delete(file);
    return [...[...open.values()].map(sessionFactsOf), ...facts];
  }

  private async factsIn(file: string): Promise<SessionFacts | undefined> {
    const mark = await markOf(file);
    if (mark === undefined) return undefined;
    const before = this.known.get(file);
    if (before?.mark === mark) return before.facts;
    const facts = SessionStore.open(file)
      .then(sessionFactsOf)
      .catch(() => {
        this.known.delete(file);
        return undefined;
      });
    this.known.set(file, { mark, facts });
    return facts;
  }
}

export function sessionFactsOf(store: SessionStore): SessionFacts {
  const { header } = store;
  const entries = store.entries();
  const name = store.name();
  const parent = header.spawnedBy?.sessionId;
  const tag = creatureTagOf(entries);
  const visiting = projectThreadTag(entries);
  const selection = store.modelSelection();
  const effort = store.effort();
  const mode = outsideModeOf(store);
  const changes = latestSessionTotals(store.activePath());
  return {
    id: header.id,
    ...(parent !== undefined && { parent }),
    directory: header.cwd,
    ...(name !== undefined && { name }),
    title: sessionTitle(store),
    createdAt: header.timestamp,
    lastActivityAt: lastStampIn(entries) ?? header.timestamp,
    ...(tag !== undefined && { tag }),
    ...(visiting !== undefined && { visiting }),
    ended: conversationEndedOf(entries) !== undefined,
    ...(selection !== undefined && {
      model: { provider: selection.provider, model: selection.modelId },
    }),
    ...(effort !== undefined && isEffortLevel(effort) && { effort }),
    ...(mode !== undefined && { mode }),
    ...(changes !== undefined && { changes }),
  };
}

interface KnownFile {
  mark: string;
  facts: Promise<SessionFacts | undefined>;
}

const filesAtOnce = 16;

async function sessionFilesUnder(dir: string): Promise<string[]> {
  const names = await namesIn(dir);
  const files = names.filter(isSessionFile).map((name) => join(dir, name));
  const childDirs = new Set(
    names.filter((name) => name.endsWith(childDirSuffix)).map((name) => join(dir, name)),
  );
  const children = await Promise.all(
    files
      .map(childDirFor)
      .filter((childDir) => childDirs.has(childDir))
      .map(async (childDir) =>
        (await namesIn(childDir)).filter(isSessionFile).map((name) => join(childDir, name)),
      ),
  );
  return [...files, ...children.flat()];
}

function isSessionFile(name: string): boolean {
  return name.endsWith(".jsonl");
}

function namesIn(dir: string): Promise<string[]> {
  return readdir(dir).catch((cause: unknown) => {
    if (isMissingFileError(cause)) return [];
    throw cause;
  });
}

async function markOf(file: string): Promise<string | undefined> {
  const found = await stat(file).catch(() => undefined);
  return found === undefined ? undefined : `${found.size} ${found.mtimeMs}`;
}

function lastStampIn(entries: readonly SessionEntry[]): string | undefined {
  return entries.findLast((entry) => entry.timestamp !== "")?.timestamp;
}
