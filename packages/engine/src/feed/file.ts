import { jsonFileStore, renameOverSync, toError } from "@keywork/shared";
import { z } from "zod";
import { settingKinds } from "../show/setting.ts";
import {
  type FeedItem,
  type FeedLine,
  type FeedState,
  type FeedWork,
  feedStates,
} from "./types.ts";

export interface KeptItem {
  id: string;
  key: string;
  seq: number;
  work: FeedWork;
  state: FeedState;
  line: FeedLine | null;
  held: boolean;
  stale: boolean;
  at: string;
  stateAt: string;
  changedAt: string;
  settledAt: string | null;
  seenAt: string | null;
  openedAt: string | null;
  quietedAt: string | null;
  putAwayAt: string | null;
  aged: boolean;
  saidAt: string | null;
}

export interface KeptFeedState {
  seq: number;
  items: KeptItem[];
  folded: Record<string, number>;
  gone: { id: string; seq: number }[];
  foldedProjectItems: { key: string; stateAt: string }[];
}

export interface KeptFeed {
  load(): KeptFeedState;
  save(state: KeptFeedState): void;
}

export function keptFeedFile(file: string, notice: (line: string) => void): KeptFeed {
  const store = jsonFileStore<KeptFeedFile>({
    file,
    mode: "strict",
    private: true,
    validate: (data) => ({ version: keptVersion, ...stateOf(keptShapeOf(data)) }),
    error: (at, detail) => new Error(`${at} is ${detail}`),
  });
  let lastSaveFailed = false;
  return {
    load: () => {
      try {
        const read = store.read();
        if (read === undefined) return emptyFeed();
        const { version: _version, ...state } = read;
        return state;
      } catch (cause) {
        notice(unreadableWords(file, cause, setAside(file)));
        return emptyFeed();
      }
    },
    save: (state) => {
      try {
        store.write({ version: keptVersion, ...state });
        lastSaveFailed = false;
      } catch (cause) {
        if (!lastSaveFailed) notice(unsavedWords(file, cause));
        lastSaveFailed = true;
      }
    },
  };
}

const keptVersion = 1;

type KeptFeedFile = KeptFeedState & { version: typeof keptVersion };

function emptyFeed(): KeptFeedState {
  return { seq: 0, items: [], folded: {}, gone: [], foldedProjectItems: [] };
}

const moment = z.string().refine((at) => !Number.isNaN(Date.parse(at)), "a time");
const lineBy = z.enum(["creature", "engine"]);
const tier = z.enum(["interrupt", "digest", "log"]);

const about = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("conversation"), turn: z.string().nullable() }),
  z.strictObject({ kind: z.literal("thread") }),
  z.strictObject({
    kind: z.literal("chore"),
    routineId: z.string(),
    runId: z.string().nullable(),
  }),
  z.strictObject({ kind: z.literal("upkeep"), questionId: z.string(), promise: z.string() }),
  z.strictObject({ kind: z.literal("memory") }),
  z.strictObject({
    kind: z.literal("honour"),
    honour: z.strictObject({
      holder: z.string().nullable(),
      kind: z.string(),
      tier: z.number().int(),
      with: z.string().nullable(),
    }),
  }),
]);

const needs = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ask"), callId: z.string(), tool: z.string() }),
  z.strictObject({ kind: z.literal("grants"), routineId: z.string() }),
  z.strictObject({ kind: z.literal("run"), routineId: z.string(), runId: z.string() }),
  z.strictObject({ kind: z.literal("invalid"), routineId: z.string() }),
  z.strictObject({
    kind: z.literal("question"),
    questionId: z.string(),
    choices: z.array(z.strictObject({ id: z.string(), label: z.string() })),
  }),
  z.strictObject({ kind: z.literal("review"), pending: z.number().int().nonnegative() }),
]);

const file = z.strictObject({
  path: z.string(),
  added: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
});

const work = z.strictObject({
  creature: z.string().nullable(),
  about,
  title: z.string(),
  session: z.string().nullable(),
  project: z.string().nullable(),
  directory: z.string().nullable(),
  delivery: z.string().nullable(),
  files: z.array(file),
  running: z.boolean(),
  waiting: z.array(z.strictObject({ key: z.string(), needs, tier, line: z.string() })),
  outcome: z.enum(["delivered", "replied", "stopped", "earned"]).nullable(),
  runTier: tier.nullable(),
  line: z.strictObject({ text: z.string(), by: lineBy }).nullable(),
  said: z.strictObject({ text: z.string(), by: lineBy }).nullable(),
  things: z.array(
    z.strictObject({
      setting: z.string().min(1),
      standing: z.enum(["out", "ready"]),
      kind: z.enum(settingKinds),
      ref: z.string(),
      title: z.string().nullable(),
      by: lineBy,
    }),
  ),
  visitor: z.string().min(1).optional(),
  projectItem: z.string().min(1).optional(),
});

const keptItem = z.strictObject({
  id: z.string().min(1),
  key: z.string().min(1),
  seq: z.number().int().nonnegative(),
  work,
  state: z.enum(feedStates),
  line: z.strictObject({ text: z.string(), by: lineBy, at: moment, since: moment }).nullable(),
  held: z.boolean(),
  stale: z.boolean(),
  at: moment,
  stateAt: moment,
  changedAt: moment,
  settledAt: moment.nullable(),
  seenAt: moment.nullable(),
  openedAt: moment.nullable(),
  quietedAt: moment.nullable(),
  putAwayAt: moment.nullable(),
  aged: z.boolean().default(false),
  saidAt: moment.nullable(),
});

const keptShape = z.strictObject({
  version: z.literal(keptVersion),
  seq: z.number().int().nonnegative(),
  items: z.array(keptItem),
  folded: z.record(z.string(), z.number().int().nonnegative()),
  gone: z.array(z.strictObject({ id: z.string(), seq: z.number().int().nonnegative() })),
  foldedProjectItems: z
    .array(z.strictObject({ key: z.string().min(1), stateAt: moment }))
    .default([]),
});

type KeptShape = z.infer<typeof keptShape>;

const itemOnTheWire = z.strictObject({
  id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  creature: z.string().nullable(),
  about,
  title: z.string(),
  state: z.enum(feedStates),
  line: z.strictObject({ text: z.string(), by: lineBy, at: moment, since: moment }).nullable(),
  needs: needs.nullable(),
  tier,
  held: z.boolean(),
  stale: z.boolean(),
  session: z.string().nullable(),
  project: z.string().nullable(),
  directory: z.string().nullable(),
  delivery: z.string().nullable(),
  files: z.array(file),
  set: z
    .strictObject({
      by: lineBy,
      out: z.boolean(),
      things: z.array(
        z.strictObject({
          setting: z.string().min(1).nullable(),
          standing: z.enum(["out", "ready", "planned"]),
          kind: z.enum(settingKinds),
          ref: z.string(),
          title: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
  at: moment,
  stateAt: moment,
  changedAt: moment,
  settledAt: moment.nullable(),
  seenAt: moment.nullable(),
  openedAt: moment.nullable(),
  quietedAt: moment.nullable(),
  putAwayAt: moment.nullable(),
  aged: z.boolean().default(false),
});

export function feedItemsOf(data: unknown): FeedItem[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap((row) => {
    const parsed = itemOnTheWire.safeParse(row);
    return parsed.success ? [parsed.data as FeedItem] : [];
  });
}

function keptShapeOf(data: unknown): KeptShape {
  const parsed = keptShape.safeParse(data);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const at = issue?.path.join(".") ?? "";
  throw new Error(`not a feed: ${at === "" ? "" : `${at}: `}${issue?.message ?? ""}`);
}

function stateOf({ version: _version, ...state }: KeptShape): KeptFeedState {
  return state as KeptFeedState;
}

type SetAside = { moved: true; to: string } | { moved: false; reason: string };

function setAside(file: string): SetAside {
  const to = `${file}.unreadable`;
  try {
    renameOverSync(file, to);
    return { moved: true, to };
  } catch (cause) {
    return { moved: false, reason: oneLine(toError(cause).message) };
  }
}

function unreadableWords(file: string, cause: unknown, aside: SetAside): string {
  const where = aside.moved
    ? `it was moved to ${aside.to}`
    : `it could not be moved aside (${aside.reason})`;
  return `the feed at ${file} is unreadable (${oneLine(toError(cause).message)}); it starts empty and ${where}`;
}

function unsavedWords(file: string, cause: unknown): string {
  return `the feed could not be saved to ${file} (${oneLine(toError(cause).message)}); it stays in memory and the next change saves it again`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
