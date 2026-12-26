import { Asks } from "./claude-asks.ts";
import {
  type Account,
  accountIn,
  checksItself,
  endingOf,
  limitReachedIn,
  modelsIn,
  planIn,
  planPushed,
  signInFirst,
  userMessage,
} from "./claude-forms.ts";
import { LentTools } from "./claude-lent.ts";
import type { ControlHandlers } from "./claude-lines.ts";
import {
  bypass,
  hasMode,
  modeLabel,
  modeOffered,
  modesOffered,
  modeWanted,
  spokenMode,
} from "./claude-modes.ts";
import {
  conversationArgs,
  type Greeted,
  greeted,
  keyKeptBack,
  lookingArgs,
  ownModel,
  versionOf,
} from "./claude-program.ts";
import { Telling } from "./claude-telling.ts";
import type {
  LinkLooking,
  LinkOpening,
  OutsideDialect,
  OutsideLink,
  OutsideSighting,
  OutsideWords,
  TurnSettings,
} from "./dialect.ts";
import { type Fields, fieldsOf, listIn, textIn } from "./fields.ts";
import type { LimitSaid } from "./limit.ts";
import { PeerRefusalError } from "./lines.ts";
import { ModeNotHad } from "./mode.ts";
import { outsideAgentLabels } from "./names.ts";

export const claudeDialect: OutsideDialect = {
  id: "claude",
  label: outsideAgentLabels.claude,
  program: "claude",
  open: (opening) => ClaudeLink.open(opening),
  look,
};

async function look(looking: LinkLooking): Promise<OutsideSighting> {
  const [version, sighting] = await Promise.all([versionOf(looking), sightingOf(looking)]);
  return { ...(version !== undefined && { version }), ...sighting };
}

async function sightingOf(looking: LinkLooking): Promise<OutsideSighting> {
  const { peer, program, greeting } = await greeted(looking, {
    args: lookingArgs,
    withinMs: looking.answerMs,
    handlers: silentHandlers,
  });
  const ask = (subtype: string, withinMs: number): Promise<Fields | undefined> =>
    peer.request(subtype, {}, withinMs).then(fieldsOf, () => undefined);
  const account = accountIn(greeting);
  const signedOut = !account.signedIn;
  const usage = signedOut ? Promise.resolve(undefined) : ask("get_usage", usageWithinMs);
  const reading = usage.then((said) =>
    said === undefined ? undefined : planIn(said, account.plan),
  );
  const [settings, soon] = await Promise.all([
    ask("get_settings", looking.answerMs),
    Promise.race([reading.then((plan) => ({ plan })), pause(usageWaitedForMs)]),
  ]);
  const closing = reading.then(() => program.close());
  if (soon === undefined) void closing.catch(() => undefined);
  else await closing;
  const plan = soon?.plan;
  const detail = detailOf(account);
  return {
    standing: signedOut ? "signed-out" : "ready",
    ...(detail !== undefined && { detail }),
    models: modelsIn(greeting, settings),
    modes: modesOffered({
      startsIn: textIn(greeting, "current_permission_mode"),
      settings,
      checksItself: checksItself(greeting),
    }),
    ...(plan !== undefined && { plan }),
    ...(soon === undefined && { planLater: reading }),
  };
}

function pause(ms: number): Promise<undefined> {
  return new Promise((done) => setTimeout(done, ms, undefined).unref());
}

// The program asks its own server how the plan stands. Seen to take 1 s one hour and 13 s the next.
const usageWithinMs = 60_000;
const usageWaitedForMs = 1_500;

function detailOf({ signedIn, paidOtherwise }: Account): string | undefined {
  const key = keyKeptBack();
  const kept =
    key === undefined
      ? undefined
      : `${key} is set for the engine and is not passed on, so Claude is paid the way you set it up in Claude itself`;
  const parts = [signedIn ? paidOtherwise : signInFirst, kept].filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(". ");
}

const silentHandlers: ControlHandlers = { heard: () => undefined, asked: () => undefined };

class ClaudeLink implements OutsideLink {
  static async open(opening: LinkOpening): Promise<ClaudeLink> {
    const link = new ClaudeLink(opening);
    await link.start(opening.settings, opening.signal);
    return link;
  }

  readonly session: string;
  private readonly telling: Telling;
  private readonly lent: LentTools;
  private readonly asks: Asks;
  private readonly modeNotHad: ModeNotHad;
  private readonly ending = new AbortController();
  private readonly unheard = new Map<string, WordsSent>();
  private run: Greeted | undefined;
  private settings: TurnSettings;
  private known: boolean;
  private account: Account = { signedIn: true, plan: undefined, paidOtherwise: undefined };
  private paidByKey = false;
  private beyondPlan = false;
  private limitSaid: LimitSaid | undefined;
  private toldLeftAside = false;
  private mode: string | undefined;
  private modeTold = false;
  private active: ActiveTurn | undefined;
  private nextTurn: ReturnType<typeof setTimeout> | undefined;

  private constructor(private readonly opening: LinkOpening) {
    const { stage, backstage, place, tools, resume } = opening;
    this.session = resume ?? crypto.randomUUID();
    this.known = resume !== undefined;
    this.settings = opening.settings;
    this.telling = new Telling({ stage, backstage, place, paidByPlan: () => this.paidByPlan() });
    this.lent = new LentTools(tools, (id, name, args) =>
      (this.working() ? stage : backstage).run(id, name, args),
    );
    this.asks = new Asks({
      telling: this.telling,
      lent: this.lent,
      stopped: () => this.active?.stop(),
    });
    this.modeNotHad = new ModeNotHad(claudeDialect.label, (text) => stage.noticed(text));
  }

  working(): boolean {
    return this.active !== undefined;
  }

  leftRunning(): boolean {
    return this.telling.leftRunning;
  }

  helpersOut(): number {
    return this.telling.helpersOut;
  }

  async stopHelpers(): Promise<boolean> {
    const tasks = this.telling.tasksOfHelpers();
    const { answerMs } = this.opening;
    await Promise.all(
      tasks.map((task_id) => this.run?.peer.request("stop_task", { task_id }, answerMs)),
    );
    return tasks.length > 0;
  }

  async say(words: OutsideWords, settings: TurnSettings): Promise<void> {
    const busyByItself = this.active !== undefined;
    const active = new ActiveTurn();
    active.attended = true;
    this.active = active;
    try {
      await this.follow(this.inTheModeItHas(settings));
    } catch (cause) {
      this.settle();
      throw cause;
    }
    if (active.stopped) {
      this.finish({});
      return;
    }
    active.begun = true;
    this.sendUnheard(words, busyByItself ? "into work under way" : "to begin a turn");
  }

  async steer(words: OutsideWords): Promise<boolean> {
    if (this.active?.begun !== true || this.active.stopped) return false;
    this.active.attended = true;
    this.sendUnheard(words, "into work under way");
    return true;
  }

  async interrupt(): Promise<void> {
    const { active } = this;
    if (active === undefined) return;
    active.stop();
    if (active.begun) {
      const answer = fieldsOf(await this.run?.peer.request("interrupt", {}));
      const waiting = listIn(answer, "still_queued").length > 0 || this.wordsWaitBehindWork();
      if (waiting) throw new Error("it would go on with what was said after");
    }
    await active.ended;
  }

  async close(): Promise<void> {
    if (this.run === undefined) this.ending.abort();
    await this.run?.program.close();
  }

  async kill(): Promise<void> {
    this.ending.abort();
    await this.run?.program.kill();
  }

  // Claude may have begun a turn of its own that it has not told of yet, so only its replay of these
  // words says that the next result answers them.
  private sendUnheard(words: OutsideWords, sent: WordsSent): void {
    const uuid = crypto.randomUUID();
    this.unheard.set(uuid, sent);
    this.program().send(userMessage(words, uuid));
  }

  private wordsWaitBehindWork(): boolean {
    return [...this.unheard.values()].includes("into work under way");
  }

  private program(): Greeted["program"] {
    if (this.run === undefined) throw new Error("Claude is not running");
    return this.run.program;
  }

  private async start(settings: TurnSettings, signal: AbortSignal): Promise<void> {
    const { opening } = this;
    let gone = false;
    let run: Greeted | undefined;
    run = await greeted(opening, {
      args: conversationArgs(
        settings,
        this.known ? { resume: this.session } : { begin: this.session },
      ),
      withinMs: opening.answerMs * startHooksTake,
      appended: opening.instructions,
      lends: this.lent.servers,
      handlers: {
        heard: (line) => this.heard(line),
        asked: (subtype, request, withdrawn) => this.asks.asked(subtype, request, withdrawn),
      },
      signal,
      ended: (reason) => {
        gone = true;
        if (run === undefined || this.run !== run) return;
        this.settle();
        opening.ended(reason);
      },
    });
    if (gone) throw new Error("Claude ended as soon as it had begun");
    this.run = run;
    this.account = accountIn(run.greeting);
    this.settings = settings;
    const mode = modeWanted(settings.mode);
    this.mode =
      mode === undefined ? textIn(run.greeting, "current_permission_mode") : spokenMode(mode);
    this.modeTold = false;
  }

  // Claude may itself have gone to a mode that is not offered here: it is in it, so nothing is told.
  private inTheModeItHas(wanted: TurnSettings): TurnSettings {
    const { mode } = wanted;
    if (mode === undefined || hasMode(mode)) return wanted;
    if (this.mode === undefined || modeOffered(this.mode) !== mode) this.modeNotHad.say(mode);
    return { ...wanted, mode: this.settings.mode };
  }

  private async follow(wanted: TurnSettings): Promise<void> {
    if (await this.changedInPlace(wanted)) {
      this.settings = wanted;
      return;
    }
    if (this.telling.leftRunning) {
      this.opening.stage.noticed(
        "Claude was started again to work the way you chose, which ended what it had left running in the background",
      );
    }
    const before = this.run;
    this.run = undefined;
    try {
      await before?.program.close();
      this.telling.programOver();
      await this.start(wanted, this.ending.signal);
    } catch (cause) {
      this.opening.ended(cause instanceof Error ? cause : new Error(String(cause)));
      throw cause;
    }
  }

  private async changedInPlace({ model, effort, mode }: TurnSettings): Promise<boolean> {
    const now = this.settings;
    if (effort !== now.effort) return false;
    if (modeWanted(mode) !== modeWanted(now.mode) && !(await this.modeTaken(mode))) return false;
    return (model ?? ownModel) === (now.model ?? ownModel) || this.modelTaken(model);
  }

  private async modeTaken(mode: string | undefined): Promise<boolean> {
    const wanted = modeWanted(mode);
    if (wanted === undefined || wanted === bypass) return false;
    const spoken = spokenMode(wanted);
    const taken = await this.taken("set_permission_mode", { mode: spoken });
    if (taken) {
      this.mode = spoken;
      this.modeTold = false;
    }
    return taken;
  }

  private async modelTaken(model: string | undefined): Promise<boolean> {
    return model !== undefined && model !== ownModel && this.taken("set_model", { model });
  }

  private async taken(subtype: string, request: Fields): Promise<boolean> {
    try {
      await this.run?.peer.request(subtype, request, this.opening.answerMs);
      return true;
    } catch (cause) {
      if (cause instanceof PeerRefusalError) return false;
      throw cause;
    }
  }

  private heard(line: Fields): void {
    this.telling.heard(line);
    switch (line.type) {
      case "system":
        if (line.subtype === "init") this.turnBegun(line);
        if (line.subtype === "status") this.checkMode(textIn(line, "permissionMode"));
        return;
      case "user":
        if (line.isReplay === true) this.unheard.delete(textIn(line, "uuid") ?? "");
        return;
      case "rate_limit_event":
        this.planTold(fieldsOf(line.rate_limit_info));
        return;
      case "result":
        this.turnOver(line);
        return;
    }
  }

  private turnBegun(line: Fields): void {
    clearTimeout(this.nextTurn);
    this.known = true;
    this.paidByKey = ![undefined, "none"].includes(textIn(line, "apiKeySource"));
    this.active ??= startedByItself(this.opening.wentOn(this.telling.takeNews()));
    this.checkMode(textIn(line, "permissionMode"));
  }

  // A plan that was agreed to, an answer that carried a mode, or a rule of his can move the program on.
  private checkMode(mode: string | undefined): void {
    if (mode === undefined) return;
    const before = this.mode;
    const notTaken = !this.modeTold;
    this.modeTold = true;
    this.mode = mode;
    if (before === undefined || mode === before) return;
    const offered = modeOffered(mode);
    this.settings = { ...this.settings, mode: offered };
    this.opening.modeMoved(offered);
    if (notTaken) {
      this.opening.stage.noticed(
        `Claude works in “${modeLabel(mode)}” now, not in “${modeLabel(before)}”`,
      );
    }
  }

  private turnOver(result: Fields): void {
    if (this.unheard.size === 0 || this.active?.stopped === true) {
      this.finish(result);
      return;
    }
    clearTimeout(this.nextTurn);
    this.nextTurn = setTimeout(() => this.finish(result), nextTurnBeginsWithinMs);
  }

  private finish(result: Fields): void {
    const { stage } = this.opening;
    const { attended = false, stopped = false } = this.active ?? {};
    const { complaint } = this.telling;
    const ending = endingOf(result, { stopped, complaint, limit: this.limitReached() });
    if (ending.outcome === "completed" && this.lent.leftAside && !this.toldLeftAside) {
      this.toldLeftAside = true;
      stage.noticed("Claude did not take up the tools it was lent, so it works without them");
    }
    this.settle(ending.outcome);
    if (attended) stage.ended(ending);
  }

  private settle(outcome: "completed" | "interrupted" | "failed" = "interrupted"): void {
    const { active } = this;
    clearTimeout(this.nextTurn);
    this.active = undefined;
    this.unheard.clear();
    this.telling.turnOver(outcome);
    active?.over();
  }

  private paidByPlan(): boolean {
    return this.account.plan !== undefined && !this.paidByKey && !this.beyondPlan;
  }

  // A key has a rate limit of its own, which no window of a plan says anything about.
  private limitReached(): LimitSaid | undefined {
    const onAPlan = this.account.plan !== undefined && !this.paidByKey;
    const limited = this.telling.complaintCode === "rate_limit";
    return onAPlan && limited ? (this.limitSaid ?? {}) : undefined;
  }

  private planTold(info: Fields): void {
    this.beyondPlan = info.isUsingOverage === true;
    this.limitSaid = limitReachedIn(info);
    const plan = this.paidByKey ? undefined : planPushed(info);
    if (plan !== undefined) this.opening.planRead(plan);
  }
}

type WordsSent = "to begin a turn" | "into work under way";

const nextTurnBeginsWithinMs = 2_000;

// The keeper's own start hooks run before the program answers its first question.
const startHooksTake = 6;

// The program goes on by itself when something it left running is done.
function startedByItself(attended: boolean): ActiveTurn {
  const active = new ActiveTurn();
  active.begun = true;
  active.attended = attended;
  return active;
}

class ActiveTurn {
  readonly ended: Promise<void>;
  begun = false;
  attended = false;
  stopped = false;
  private end: () => void = () => undefined;

  constructor() {
    this.ended = new Promise((resolve) => {
      this.end = resolve;
    });
  }

  stop(): void {
    this.stopped = true;
  }

  over(): void {
    this.end();
  }
}
