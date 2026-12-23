import { addUsage } from "../agent.ts";
import type { ChildOutcome } from "../bus.ts";
import { childTitleOf } from "../delegation.ts";
import type { Usage } from "../messages.ts";
import { resultOf, taskOutcome, usageOf } from "./claude-forms.ts";
import { isLent } from "./claude-lent.ts";
import { callOf, isCommand, isHelper, type ToolUse } from "./claude-tools.ts";
import type { OutsideStage, VendorCall } from "./dialect.ts";
import { type Fields, fieldsOf, listIn, numberIn, textIn } from "./fields.ts";
import { nothingSpent } from "./scribe.ts";
import type { OutsidePlace } from "./tools.ts";

export interface TellingOptions {
  readonly stage: OutsideStage;
  readonly backstage: OutsideStage;
  readonly place: OutsidePlace;
  paidByPlan(): boolean;
}

/** Tells the engine what the program streams: its words, its steps and its helpers. */
export class Telling {
  complaint: string | undefined;
  /** The program's own code for why a reply failed, such as `rate_limit`. */
  complaintCode: string | undefined;
  private reply: OpenReply | undefined;
  private readonly streamed = new Set<string>();
  private readonly uses = new Map<string, HeldUse>();
  private readonly helpers = new Map<string, Helper>();
  private readonly background = new Map<string, string>();
  private readonly news: string[] = [];

  constructor(private readonly options: TellingOptions) {}

  get leftRunning(): boolean {
    return this.background.size > 0;
  }

  get helpersOut(): number {
    return this.tasksOfHelpers().length;
  }

  tasksOfHelpers(): string[] {
    return [...this.background].flatMap(([task, id]) => (this.helpers.has(id) ? [task] : []));
  }

  /** The stage for a request, which names the step it is about and the agent that takes it. */
  stageFor(request: Fields): OutsideStage {
    const use = this.uses.get(textIn(request, "tool_use_id") ?? "");
    return this.stageUnder(use?.parent ?? this.background.get(textIn(request, "agent_id") ?? ""));
  }

  private stageUnder(helper: string | undefined): OutsideStage {
    const { stage, backstage } = this.options;
    return this.isOut(helper) ? backstage : stage;
  }

  private isOut(helper: string | undefined): boolean {
    const known = this.helpers.get(helper ?? "");
    if (helper === undefined || known === undefined) return false;
    return [...this.background.values()].includes(helper) || this.isOut(known.parent);
  }

  heard(line: Fields): void {
    switch (line.type) {
      case "stream_event":
        if (textIn(line, "parent_tool_use_id") === undefined) this.streaming(fieldsOf(line.event));
        return;
      case "assistant":
        this.replied(line);
        return;
      case "user":
        this.answered(line);
        return;
      case "system":
        if (line.subtype === "task_started") this.taskBegun(line);
        if (line.subtype === "task_notification") this.taskOver(line);
        if (line.subtype === "background_tasks_changed") this.stillOut(listIn(line, "tasks"));
        return;
    }
  }

  announced(id: string): VendorCall | undefined {
    return this.uses.get(id)?.call;
  }

  askedAbout(use: ToolUse): VendorCall {
    return callOf(use, this.options.place);
  }

  askedApart(id: string): void {
    const use = this.uses.get(id);
    if (use !== undefined) use.askedApart = true;
  }

  /** What was said to be done since the last turn, which is why the program goes on by itself. */
  takeNews(): string | undefined {
    return this.news.splice(0).join("\n") || undefined;
  }

  turnOver(outcome: ChildOutcome): void {
    this.news.length = 0;
    for (const helper of [...this.helpers.keys()]) {
      if (!this.isOut(helper)) this.helperDone(helper, outcome);
    }
    this.reply = undefined;
    this.complain(undefined, undefined);
    this.streamed.clear();
    for (const [id, { parent }] of this.uses) if (!this.isOut(parent)) this.uses.delete(id);
  }

  programOver(): void {
    this.background.clear();
    this.turnOver("interrupted");
  }

  private streaming(event: Fields): void {
    switch (event.type) {
      case "message_start":
        this.replyBegun(fieldsOf(event.message));
        return;
      case "content_block_start":
        if (this.reply === undefined) return;
        this.reply.piece = `${this.reply.id}#${numberIn(event, "index") ?? 0}`;
        this.reply.heard = 0;
        return;
      case "content_block_delta":
        this.wordsStreamed(fieldsOf(event.delta));
        return;
      case "message_delta":
        if (this.reply !== undefined) {
          this.reply.counted = { ...this.reply.counted, ...fieldsOf(event.usage) };
        }
        return;
      case "message_stop":
        this.replyOver();
        return;
    }
  }

  private replyBegun(message: Fields): void {
    const id = textIn(message, "id") ?? crypto.randomUUID();
    this.complain(undefined, undefined);
    this.streamed.add(id);
    this.reply = { id, piece: `${id}#0`, heard: 0, counted: fieldsOf(message.usage) };
  }

  private replyOver(): void {
    const { reply } = this;
    this.reply = undefined;
    if (reply === undefined) return;
    this.options.stage.replied(usageOf(reply.counted, this.options.paidByPlan()));
  }

  private wordsStreamed(delta: Fields): void {
    const { reply } = this;
    const { stage } = this.options;
    if (reply === undefined) return;
    const said = delta.type === "text_delta" ? textIn(delta, "text") : undefined;
    const thought = delta.type === "thinking_delta" ? textIn(delta, "thinking") : undefined;
    reply.heard += (said ?? thought ?? "").length;
    if (said) stage.said(said, reply.piece);
    if (thought) stage.thought(thought, reply.piece);
  }

  private replied(line: Fields): void {
    const parent = textIn(line, "parent_tool_use_id");
    const message = fieldsOf(line.message);
    const blocks = listIn(message, "content").map(fieldsOf);
    const code = textIn(line, "error");
    if (code !== undefined) {
      this.complain(blocks.map((block) => textIn(block, "text") ?? "").join("\n"), code);
      return;
    }
    for (const block of blocks) {
      if (block.type === "tool_use") this.stepBegun(block, parent);
      else if (parent === undefined) this.sayTheRest(message, block);
    }
    if (parent !== undefined) this.helperCounted(parent, message);
  }

  private complain(complaint: string | undefined, code: string | undefined): void {
    this.complaint = complaint;
    this.complaintCode = code;
  }

  private sayTheRest(message: Fields, block: Fields): void {
    const { stage } = this.options;
    const id = textIn(message, "id") ?? "";
    const open = this.reply?.id === id ? this.reply : undefined;
    if (open === undefined && this.streamed.has(id)) return;
    const piece = open?.piece ?? crypto.randomUUID();
    const whole = textIn(block, block.type === "thinking" ? "thinking" : "text") ?? "";
    const rest = whole.slice(open?.heard ?? 0);
    if (open !== undefined) open.heard = Math.max(open.heard, whole.length);
    if (rest === "") return;
    if (block.type === "text") stage.said(rest, piece);
    if (block.type === "thinking") stage.thought(rest, piece);
  }

  private stepBegun(block: Fields, parent: string | undefined): void {
    const { place } = this.options;
    const stage = this.stageUnder(parent);
    const name = textIn(block, "name") ?? "";
    const id = textIn(block, "id") ?? "";
    if (toldWhenAsked.has(name) || isLent(name) || this.uses.has(id)) return;
    const input = fieldsOf(block.input);
    const call = callOf({ id, name, input }, place);
    this.uses.set(id, { name, call, parent });
    stage.started(parent === undefined ? call : { ...call, untold: true });
    if (isHelper(name)) this.helperSeen(id, input, parent);
  }

  private answered(line: Fields): void {
    const blocks = listIn(fieldsOf(line.message), "content").map(fieldsOf);
    const results = blocks.filter(({ type }) => type === "tool_result");
    const about = results.length === 1 ? fieldsOf(line.tool_use_result) : {};
    const details = listIn(line, "tool_result_meta").map(fieldsOf);
    for (const block of results) {
      const id = textIn(block, "tool_use_id") ?? "";
      const notRun = details.some(
        (detail) => detail.id === id && textIn(detail, "non_execution_kind") !== undefined,
      );
      this.stepOver(id, block, about, notRun);
    }
  }

  private stepOver(id: string, block: Fields, about: Fields, notRun: boolean): void {
    const use = this.uses.get(id);
    this.uses.delete(id);
    const launched = launchedTask(about);
    const result = resultOf({ block, about, notRun, command: isCommand(use?.name ?? "") });
    // What the program answers itself here is a note between its own parts.
    const said = launched === undefined ? result : { ...result, output: "at work on its own" };
    const told = use?.askedApart === true ? { ...said, ran: false } : said;
    this.stageUnder(use?.parent).finished(id, told);
    const task = textIn(about, "backgroundTaskId") ?? launched;
    if (task !== undefined) this.leftOut(task, id);
    else if (this.helpers.has(id)) this.helperDone(id, result.isError ? "failed" : "completed");
  }

  private taskBegun(line: Fields): void {
    const task = textIn(line, "task_id");
    const id = textIn(line, "tool_use_id");
    if (line.is_backgrounded === true && task !== undefined && id !== undefined) {
      this.leftOut(task, id);
    }
  }

  private leftOut(task: string, id: string): void {
    this.background.set(task, id);
    if (this.helpers.has(id)) this.options.stage.helperSentOff(id);
  }

  private taskOver(line: Fields): void {
    const task = textIn(line, "task_id") ?? "";
    const id = this.background.get(task) ?? textIn(line, "tool_use_id") ?? "";
    const outcome = taskOutcome(line.status);
    const helper = this.helpers.get(id);
    const news = helper ? `“${helper.title}” ${helperIs[outcome]}` : textIn(line, "summary");
    if (news !== undefined) this.news.push(news);
    this.helperDone(id, outcome);
    this.background.delete(task);
  }

  private stillOut(tasks: readonly unknown[]): void {
    const out = new Set(tasks.map((task) => textIn(fieldsOf(task), "task_id")));
    for (const task of this.background.keys()) if (!out.has(task)) this.background.delete(task);
  }

  private helperSeen(id: string, input: Fields, parent: string | undefined): void {
    const about = textIn(input, "description") ?? textIn(input, "prompt") ?? "";
    const title = childTitleOf(about) || "a helper of Claude";
    this.helpers.set(id, { title, parent, replies: new Map() });
    this.stageUnder(parent).helperStarted(id, title);
  }

  private helperCounted(helper: string, message: Fields): void {
    const reply = textIn(message, "id");
    const usage = usageOf(fieldsOf(message.usage), this.options.paidByPlan());
    if (reply !== undefined) this.helpers.get(helper)?.replies.set(reply, usage);
  }

  private helperDone(id: string, outcome: ChildOutcome): void {
    const helper = this.helpers.get(id);
    if (helper === undefined) return;
    const stage = this.stageUnder(id);
    this.helpers.delete(id);
    const [first, ...others] = helper.replies.values();
    const spent = first === undefined ? nothingSpent : others.reduce(addUsage, first);
    stage.helperFinished(id, outcome, spent);
  }
}

interface OpenReply {
  readonly id: string;
  piece: string;
  heard: number;
  counted: Fields;
}

interface Helper {
  readonly title: string;
  readonly parent: string | undefined;
  readonly replies: Map<string, Usage>;
}

const helperIs: Readonly<Record<ChildOutcome, string>> = {
  completed: "is back",
  interrupted: "was stopped",
  failed: "failed",
  denied: "was refused",
};

interface HeldUse {
  readonly name: string;
  readonly call: VendorCall;
  readonly parent: string | undefined;
  askedApart?: true;
}

// These two become a question and a plan once the program asks, and are told then.
const toldWhenAsked: ReadonlySet<string> = new Set(["AskUserQuestion", "ExitPlanMode"]);

function launchedTask(about: Fields): string | undefined {
  return about.status === "async_launched" ? textIn(about, "agentId") : undefined;
}
