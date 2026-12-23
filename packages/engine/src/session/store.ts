import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { renameOver } from "@keywork/shared";
import type { PromptOrigin } from "../bus.ts";
import { imageAmong, imageBytes } from "../images.ts";
import {
  carriesItsBytes,
  type ImagePart,
  type ImageReference,
  isImageReference,
  type Message,
  messageText,
  type Part,
  type Usage,
} from "../messages.ts";
import { type CostRollup, sessionCost } from "../pricing.ts";
import {
  type BindingEntry,
  type BranchSummaryEntry,
  buildTree,
  type CompactionEntry,
  type ContextEditEntry,
  type ContextReplacement,
  type CustomEntry,
  type CustomMessageEntry,
  contextEntriesFor,
  contextMessages,
  type EffortChangeEntry,
  type FileTrackingDetails,
  foldBinding,
  isContextEditable,
  type LabelEntry,
  type MessageEntry,
  type MessageMarks,
  type ModelChangeEntry,
  memoryFlushType,
  messageMarksOf,
  parseFileEntries,
  pathToEntry,
  quietPostureOf,
  quietPostureType,
  type SessionBinding,
  type SessionEntry,
  type SessionHeader,
  type SessionInfoEntry,
  type SessionTreeNode,
  type SpawnLineage,
  type SummaryMark,
  sessionFormatVersion,
  summaryMarksOf,
  type ThinkingLevelChangeEntry,
} from "./entries.ts";
import { PictureStore } from "./pictures.ts";
import {
  type ReviewVerdict,
  reviewVerdictType,
  type VerdictMark,
  verdictMarksOf,
} from "./review.ts";
import { SpillStore } from "./spill.ts";
import { turnFactsOf, turnProgressOf } from "./turn-facts.ts";
import { type OutcomeMark, outcomeMarksOf } from "./turn-outcomes.ts";

export interface SessionStats {
  entries: number;
  messages: number;
  userMessages: number;
  branchPoints: number;
  labels: number;
  compactions: number;
  usage: Usage;
  cost: CostRollup;
  createdAt: string;
  lastActivityAt: string;
}

export interface ReportMark {
  index: number;
  entryId: string;
  at: string;
  text: string;
  origin: PromptOrigin;
  kind?: "frame";
}

export interface SessionMarks extends MessageMarks {
  reports: ReportMark[];
  verdicts: VerdictMark[];
  outcomes: OutcomeMark[];
}

export const creatureReportType = "keywork.creature.report";

export interface HeldPicture {
  mediaType: string;
  bytes: Buffer;
}

export interface CompactionInput {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: FileTrackingDetails;
  usage?: Usage;
}

export interface BranchSummaryInput {
  fromId: string;
  summary: string;
  details?: FileTrackingDetails;
  usage?: Usage;
}

export class SessionStore {
  private readonly log: SessionEntry[] = [];
  private readonly byId = new Map<string, SessionEntry>();
  private readonly labelByTarget = new Map<string, string>();
  private leaf: string | null = null;
  private fileReady: Promise<void> | undefined;
  private prepareFile: () => Promise<void> = () => this.writeHeader();
  private writes: Promise<unknown> = Promise.resolve();
  private spillStore: SpillStore | undefined;
  private pictureStore: PictureStore | undefined;

  private constructor(
    readonly file: string,
    readonly header: SessionHeader,
    readonly droppedLines: number,
  ) {}

  static async create(
    file: string,
    cwd: string,
    now = new Date(),
    parentSession?: string,
  ): Promise<SessionStore> {
    const header: SessionHeader = {
      ...freshHeader(cwd, now),
      ...(parentSession !== undefined && { parentSession }),
    };
    return new SessionStore(file, header, 0);
  }

  static createChild(
    file: string,
    cwd: string,
    spawnedBy: SpawnLineage,
    now = new Date(),
  ): SessionStore {
    return new SessionStore(file, { ...freshHeader(cwd, now), spawnedBy }, 0);
  }

  static async open(file: string): Promise<SessionStore> {
    const content = await readFile(file, "utf8");
    const { entries, droppedLines } = parseFileEntries(content);
    const header = entries.find((entry): entry is SessionHeader => entry.type === "session");
    if (header === undefined) throw new Error(`${file} is not a keywork session file`);
    const store = new SessionStore(file, header, droppedLines);
    if (endsOnItsOwnLine(content)) store.fileReady = Promise.resolve();
    else store.prepareFile = () => closeOpenLine(file);
    store.adopt(entries.filter((entry): entry is SessionEntry => entry.type !== "session"));
    return store;
  }

  async append(
    message: Message,
    usage?: Usage,
    checkpoint?: string,
    submissionId?: string,
  ): Promise<MessageEntry> {
    return this.appendEntry(
      {
        type: "message",
        message,
        ...(usage !== undefined && { usage }),
        ...(checkpoint !== undefined && { checkpoint }),
        ...(submissionId !== undefined && { submissionId }),
      },
      () => this.movePicturesToFiles(message),
    );
  }

  async appendCompaction(input: CompactionInput): Promise<CompactionEntry> {
    return this.appendEntry({ type: "compaction", ...input });
  }

  async appendBranchSummary(input: BranchSummaryInput): Promise<BranchSummaryEntry> {
    return this.appendEntry({ type: "branch_summary", ...input });
  }

  async appendCustom(customType: string, data?: unknown): Promise<CustomEntry> {
    return this.appendEntry({ type: "custom", customType, ...(data !== undefined && { data }) });
  }

  async appendMemoryFlush([prompt, ...replies]: readonly Message[]): Promise<void> {
    if (prompt === undefined) return;
    await this.appendEntry<CustomMessageEntry>({
      type: "custom_message",
      customType: memoryFlushType,
      content: messageText(prompt),
      display: false,
    });
    for (const reply of replies) await this.append(reply);
  }

  async setLabel(targetId: string, label: string | undefined): Promise<LabelEntry> {
    this.requireEntry(targetId);
    return this.appendEntry({ type: "label", targetId, label });
  }

  async appendContextEdit(
    targetId: string,
    replacement: ContextReplacement | null,
  ): Promise<ContextEditEntry> {
    const target = this.requireEntry(targetId);
    if (!isContextEditable(target)) {
      throw new Error(`session entry ${targetId} is a ${target.type} and adds no model context`);
    }
    const kept = Array.isArray(replacement) ? await this.kept(replacement) : replacement;
    return this.appendEntry({ type: "context_edit", targetId, replacement: kept });
  }

  /** For good: out of the log, and out of the folder when no other message holds the same picture. */
  dropImages(entryId: string): Promise<number> {
    const dropping = this.writes.then(() => this.rewriteWithoutImages(entryId));
    this.writes = dropping.catch(() => undefined);
    return dropping;
  }

  pictures(): PictureStore {
    this.pictureStore ??= PictureStore.beside(this.file);
    return this.pictureStore;
  }

  /** A picture some message of this log holds, by its id: `missing` when its file is gone. */
  async picture(id: string): Promise<HeldPicture | "missing" | undefined> {
    const held = imageAmong(loggedMessages(this.log), id);
    if (held === undefined) return undefined;
    const { mediaType } = held;
    const bytes = carriesItsBytes(held) ? imageBytes(held) : await this.pictures().bytes(held);
    return bytes === undefined ? "missing" : { mediaType, bytes };
  }

  pictureNow(reference: ImageReference): ImagePart | undefined {
    return this.pictures().loadNow(reference);
  }

  async setName(name: string, pinned = false): Promise<SessionInfoEntry> {
    return this.appendEntry({ type: "session_info", name, ...(pinned && { pinned }) });
  }

  titlePinned(): boolean {
    return this.latestInfo()?.pinned === true;
  }

  spills(): SpillStore {
    this.spillStore ??= SpillStore.beside(this.file);
    return this.spillStore;
  }

  name(): string | undefined {
    return this.latestInfo()?.name;
  }

  private latestInfo(): SessionInfoEntry | undefined {
    return this.log.findLast((entry): entry is SessionInfoEntry => entry.type === "session_info");
  }

  async appendModelChange(provider: string, modelId: string): Promise<ModelChangeEntry> {
    return this.appendEntry({ type: "model_change", provider, modelId });
  }

  modelSelection(): ModelChangeEntry | undefined {
    return this.activePath().findLast(
      (entry): entry is ModelChangeEntry => entry.type === "model_change",
    );
  }

  async appendThinkingLevelChange(thinkingLevel: string): Promise<ThinkingLevelChangeEntry> {
    return this.appendEntry({ type: "thinking_level_change", thinkingLevel });
  }

  thinkingLevel(): string | undefined {
    return this.activePath().findLast(
      (entry): entry is ThinkingLevelChangeEntry => entry.type === "thinking_level_change",
    )?.thinkingLevel;
  }

  async appendEffortChange(effort: string): Promise<EffortChangeEntry> {
    return this.appendEntry({ type: "effort_change", effort });
  }

  effort(): string | undefined {
    return this.activePath().findLast(
      (entry): entry is EffortChangeEntry => entry.type === "effort_change",
    )?.effort;
  }

  appendCreatureReport(text: string, origin: PromptOrigin, kind?: "frame"): Promise<CustomEntry> {
    return this.appendCustom(creatureReportType, {
      text,
      origin,
      ...(kind !== undefined && { kind }),
    });
  }

  appendHunkVerdict(verdict: ReviewVerdict): Promise<CustomEntry> {
    return this.appendCustom(reviewVerdictType, verdict);
  }

  appendQuietChange(on: boolean): Promise<CustomEntry> {
    return this.appendCustom(quietPostureType, { on });
  }

  quiet(): boolean {
    return quietPostureOf(this.log);
  }

  appendArcBinding(arc: string | undefined): Promise<BindingEntry> {
    return this.appendEntry({ type: "binding", arc: arc ?? null });
  }

  appendBotBinding(bot: string | undefined): Promise<BindingEntry> {
    return this.appendEntry({ type: "binding", bot: bot ?? null });
  }

  appendBinding(binding: SessionBinding): Promise<BindingEntry> {
    return this.appendEntry({ type: "binding", ...binding });
  }

  binding(): SessionBinding {
    return foldBinding(this.activePath());
  }

  arcBinding(): string | undefined {
    return this.binding().arc;
  }

  botBinding(): string | undefined {
    return this.binding().bot;
  }

  branch(fromId: string): void {
    this.requireEntry(fromId);
    this.leaf = fromId;
  }

  resetLeaf(): void {
    this.leaf = null;
  }

  leafId(): string | null {
    return this.leaf;
  }

  entry(id: string): SessionEntry | undefined {
    return this.byId.get(id);
  }

  entries(): readonly SessionEntry[] {
    return this.log;
  }

  activePath(): SessionEntry[] {
    return pathToEntry(this.byId, this.leaf);
  }

  contextEntries(): SessionEntry[] {
    return contextEntriesFor(this.activePath());
  }

  summaryMarks(): SummaryMark[] {
    return summaryMarksOf(this.contextEntries());
  }

  messageMarks(lastTurnRunning = false): SessionMarks {
    const path = this.activePath();
    const context = contextEntriesFor(path);
    return {
      ...messageMarksOf(path),
      reports: reportMarksOf(context),
      verdicts: verdictMarksOf(context),
      outcomes: outcomeMarksOf(path, lastTurnRunning),
    };
  }

  messages(): Message[] {
    return contextMessages(this.contextEntries());
  }

  labels(): ReadonlyMap<string, string> {
    return this.labelByTarget;
  }

  labelFor(id: string): string | undefined {
    return this.labelByTarget.get(id);
  }

  entryForLabel(label: string): SessionEntry | undefined {
    for (const [targetId, name] of this.labelByTarget) {
      if (name === label) return this.byId.get(targetId);
    }
    return undefined;
  }

  tree(): SessionTreeNode[] {
    const active = new Set(this.activePath().map((entry) => entry.id));
    return buildTree(this.log, this.labelByTarget, active);
  }

  async clone(targetFile: string, leafId?: string): Promise<SessionStore> {
    const path = pathToEntry(this.byId, leafId ?? this.leaf);
    if (path.length === 0) throw new Error("cannot clone an empty session path");
    const clone = await SessionStore.create(targetFile, this.header.cwd, new Date(), this.file);
    await clone.materialize();
    const copied: SessionEntry[] = [];
    for (const entry of path) copied.push(await clone.withPicturesFrom(this, entry));
    const lines = copied.map((entry) => `${JSON.stringify(entry)}\n`).join("");
    await appendFile(targetFile, lines, "utf8");
    clone.adopt(copied);
    return clone;
  }

  stats(): SessionStats {
    const messages = this.log.filter((entry): entry is MessageEntry => entry.type === "message");
    const timestamps = this.log.map((entry) => entry.timestamp).filter((stamp) => stamp !== "");
    return {
      entries: this.log.length,
      messages: messages.length,
      userMessages: messages.filter((entry) => entry.message.role === "user").length,
      branchPoints: countBranchPoints(this.log),
      labels: this.labelByTarget.size,
      compactions: this.log.filter((entry) => entry.type === "compaction").length,
      usage: sumUsage(this.log),
      cost: sessionCost(this.log),
      createdAt: this.header.timestamp,
      lastActivityAt: timestamps.at(-1) ?? this.header.timestamp,
    };
  }

  private appendEntry<T extends SessionEntry>(
    body: Omit<T, "id" | "parentId" | "timestamp">,
    first: () => Promise<void> = async () => undefined,
  ): Promise<T> {
    const write = this.writes.then(first).then(() => this.persistAsLeaf<T>(body));
    this.writes = write.catch(() => undefined);
    return write;
  }

  /** The log keeps a picture's reference, so the message it was handed keeps no more than that. */
  private async movePicturesToFiles(message: Message): Promise<void> {
    if (message.parts.some(carriesItsBytes)) message.parts = await this.kept(message.parts);
  }

  /** One after another, so that a picture a message carries twice is written once. */
  private async kept(parts: readonly Part[]): Promise<Part[]> {
    const kept: Part[] = [];
    for (const part of parts) {
      kept.push(carriesItsBytes(part) ? await this.pictures().keep(part) : part);
    }
    return kept;
  }

  private async withPicturesFrom(source: SessionStore, entry: SessionEntry): Promise<SessionEntry> {
    if (entry.type !== "message" || !entry.message.parts.some(isImage)) return entry;
    for (const reference of entry.message.parts.filter(isImageReference)) {
      await source.pictures().copyTo(this.pictures(), reference);
    }
    return { ...entry, message: { ...entry.message, parts: await this.kept(entry.message.parts) } };
  }

  private async persistAsLeaf<T extends SessionEntry>(
    body: Omit<T, "id" | "parentId" | "timestamp">,
  ): Promise<T> {
    const entry = {
      ...body,
      id: crypto.randomUUID(),
      parentId: this.leaf,
      timestamp: new Date().toISOString(),
    } as T;
    await this.materialize();
    await appendFile(this.file, `${JSON.stringify(entry)}\n`, "utf8");
    this.index(entry);
    this.leaf = entry.id;
    return entry;
  }

  private async rewriteWithoutImages(entryId: string): Promise<number> {
    const entry = this.byId.get(entryId);
    if (entry?.type !== "message") return 0;
    const dropped = entry.message.parts.filter(isImage);
    if (dropped.length === 0) return 0;
    await this.materialize();
    const lines = (await readFile(this.file, "utf8")).split("\n");
    const rewritten = `${this.file}.rewriting`;
    await writeFile(rewritten, lines.map(withoutImagesOf(entryId)).join("\n"), "utf8");
    await renameOver(rewritten, this.file);
    entry.message = withoutImages(entry.message);
    await this.dropFilesNothingHolds(dropped.filter(isImageReference));
    return dropped.length;
  }

  private async dropFilesNothingHolds(references: readonly ImageReference[]): Promise<void> {
    const messages = loggedMessages(this.log);
    const orphaned = references.filter(({ id }) => imageAmong(messages, id) === undefined);
    await Promise.all(orphaned.map((reference) => this.pictures().drop(reference)));
  }

  private materialize(): Promise<void> {
    this.fileReady ??= this.prepareFile();
    return this.fileReady;
  }

  private async writeHeader(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await appendFile(this.file, `${JSON.stringify(this.header)}\n`, "utf8");
  }

  private adopt(entries: readonly SessionEntry[]): void {
    for (const entry of entries) this.index(entry);
    this.leaf = entries.at(-1)?.id ?? null;
  }

  private index(entry: SessionEntry): void {
    this.log.push(entry);
    this.byId.set(entry.id, entry);
    this.pinTurnCheckpoint(entry);
    if (entry.type !== "label") return;
    if (entry.label === undefined || entry.label === "") this.labelByTarget.delete(entry.targetId);
    else this.labelByTarget.set(entry.targetId, entry.label);
  }

  private pinTurnCheckpoint(entry: SessionEntry): void {
    const facts = turnFactsOf(entry) ?? turnProgressOf(entry);
    if (facts?.checkpoint === undefined) return;
    const prompt = this.byId.get(facts.prompt);
    if (prompt?.type !== "message" || prompt.checkpoint !== undefined) return;
    prompt.checkpoint = facts.checkpoint;
  }

  private requireEntry(id: string): SessionEntry {
    const entry = this.byId.get(id);
    if (entry === undefined) throw new Error(`no session entry with id ${id}`);
    return entry;
  }
}

function withoutImagesOf(entryId: string): (line: string) => string {
  return (line) => {
    if (!line.includes(entryId)) return line;
    const entry = messageEntryIn(line);
    if (entry?.id !== entryId) return line;
    return JSON.stringify({ ...entry, message: withoutImages(entry.message) });
  };
}

function messageEntryIn(line: string): MessageEntry | undefined {
  try {
    const entry = JSON.parse(line) as Partial<MessageEntry>;
    return entry.type === "message" && entry.message !== undefined
      ? (entry as MessageEntry)
      : undefined;
  } catch {
    return undefined;
  }
}

function withoutImages(message: Message): Message {
  const kept = message.parts.filter((part) => !isImage(part));
  const dropped = message.parts.length - kept.length;
  return { ...message, parts: kept.length > 0 ? kept : [forgottenPictures(dropped)] };
}

function forgottenPictures(count: number): Part {
  const what = count === 1 ? "a picture" : `${count} pictures`;
  return { type: "text", text: `(${what}, since forgotten)` };
}

function isImage(part: Part): part is ImagePart | ImageReference {
  return part.type === "image";
}

function loggedMessages(entries: readonly SessionEntry[]): Message[] {
  return entries.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
}

function freshHeader(cwd: string, now: Date): SessionHeader {
  return {
    type: "session",
    version: sessionFormatVersion,
    id: crypto.randomUUID(),
    timestamp: now.toISOString(),
    cwd,
  };
}

function countBranchPoints(entries: readonly SessionEntry[]): number {
  const childCounts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.parentId === null || entry.type === "label" || entry.type === "session_info")
      continue;
    childCounts.set(entry.parentId, (childCounts.get(entry.parentId) ?? 0) + 1);
  }
  return [...childCounts.values()].filter((count) => count > 1).length;
}

function sumUsage(entries: readonly SessionEntry[]): Usage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheCreation = 0;
  let cacheRead = 0;
  for (const entry of entries) {
    if (entry.type !== "message" && entry.type !== "compaction" && entry.type !== "branch_summary")
      continue;
    inputTokens += entry.usage?.inputTokens ?? 0;
    outputTokens += entry.usage?.outputTokens ?? 0;
    cacheCreation += entry.usage?.cacheCreationInputTokens ?? 0;
    cacheRead += entry.usage?.cacheReadInputTokens ?? 0;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cacheCreation > 0 && { cacheCreationInputTokens: cacheCreation }),
    ...(cacheRead > 0 && { cacheReadInputTokens: cacheRead }),
  };
}

function endsOnItsOwnLine(content: string): boolean {
  return content.endsWith("\n");
}

function closeOpenLine(file: string): Promise<void> {
  return appendFile(file, "\n", "utf8");
}

export function reportMarksOf(contextEntries: readonly SessionEntry[]): ReportMark[] {
  const marks: ReportMark[] = [];
  let index = 0;
  for (const entry of contextEntries) {
    const report = creatureReportOf(entry);
    if (report !== undefined) {
      marks.push({ index, entryId: entry.id, at: entry.timestamp, ...report });
    }
    index += contextMessages([entry]).length;
  }
  return marks;
}

function creatureReportOf(
  entry: SessionEntry,
): Pick<ReportMark, "text" | "origin" | "kind"> | undefined {
  if (entry.type !== "custom" || entry.customType !== creatureReportType) return undefined;
  const { data } = entry;
  if (typeof data !== "object" || data === null) return undefined;
  if (!("text" in data) || typeof data.text !== "string") return undefined;
  if (!("origin" in data) || !isPromptOrigin(data.origin)) return undefined;
  const framed = "kind" in data && data.kind === "frame";
  return { text: data.text, origin: data.origin, ...(framed && { kind: "frame" as const }) };
}

function isPromptOrigin(value: unknown): value is PromptOrigin {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    typeof value.kind === "string" &&
    promptOriginKinds.has(value.kind)
  );
}

const promptOriginKinds: ReadonlySet<string> = new Set([
  "creature",
  "external",
  "keeper",
  "answer",
  "reach",
  "program",
]);
