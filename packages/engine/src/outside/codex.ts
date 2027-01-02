import { addUsage, type Permit } from "../agent.ts";
import type { ChildOutcome } from "../bus.ts";
import { childTitleOf } from "../delegation.ts";
import type { Usage } from "../messages.ts";
import { engineVersion } from "../version.ts";
import {
  accessAnswers,
  type CodexAnswer,
  changeAnswers,
  commandAnswers,
  decisionFor,
  requestOf,
} from "./codex-answers.ts";
import {
  billedIn,
  changeOf,
  commandIn,
  endingOf,
  everyModel,
  hasFields,
  helperOutcome,
  inputOf,
  modelOf,
  offered,
  planOf,
  planRead,
  questionOf,
  resultOf,
  serverAnswer,
  signInFirst,
  toolAnswer,
  usageOf,
  vendorAnswers,
} from "./codex-forms.ts";
import { type AskCodex, FollowedMode, modeHad, modesOf, openedIn } from "./codex-modes.ts";
import {
  type LinkLooking,
  type LinkOpening,
  type OutsideDialect,
  type OutsideLink,
  type OutsideRequest,
  type OutsideSighting,
  type OutsideWords,
  SessionUnknownError,
  type TurnSettings,
  type VendorCall,
} from "./dialect.ts";
import { type Fields, fieldsOf, listIn, numberIn, textIn } from "./fields.ts";
import { type PeerAnswer, type PeerHandlers, PeerRefusalError, RequestPeer } from "./lines.ts";
import { ModeNotHad } from "./mode.ts";
import { outsideAgentLabels } from "./names.ts";
import { RunningProgram } from "./program.ts";
import { nothingSpent } from "./scribe.ts";
import { commandCall, fileCalls, serverCall, withoutShell } from "./tools.ts";

export const codexDialect: OutsideDialect = {
  id: "codex",
  label: outsideAgentLabels.codex,
  program: "codex",
  open: (opening) => CodexLink.open(opening),
  look,
};

async function look(looking: LinkLooking): Promise<OutsideSighting> {
  const { peer, program, version } = await connected(looking, silentHandlers);
  try {
    const ask: AskCodex = (method, params) => peer.request(method, params, looking.answerMs);
    const [account, models, modes] = await Promise.all([
      ask("account/read", { refreshToken: false }).then(fieldsOf),
      everyModel(ask),
      modesOf(ask),
    ]);
    const signedOut = account.account === null && account.requiresOpenaiAuth === true;
    const sighting = { ...(version !== undefined && { version }), models, modes };
    if (signedOut) return { ...sighting, standing: "signed-out", detail: signInFirst };
    const plan = await ask("account/rateLimits/read", {}).then(planRead, () => undefined);
    return { ...sighting, standing: "ready", ...(plan !== undefined && { plan }) };
  } finally {
    await program.close();
  }
}

class CodexLink implements OutsideLink {
  static async open(opening: LinkOpening): Promise<CodexLink> {
    const link = new CodexLink(opening);
    await link.connect();
    return link;
  }

  private thread = "";
  private peer!: RequestPeer;
  private program!: RunningProgram;
  private active: ActiveTurn | undefined;
  private countedTokens: number | undefined;
  private billed: Usage["billed"] = "unknown";
  private accountRead: Promise<void> = Promise.resolve();
  private readonly mode: FollowedMode;
  private readonly modeNotHad: ModeNotHad;
  private readonly items = new Map<string, readonly string[]>();
  private readonly heard = new Map<string, number>();
  private readonly helpers = new Map<string, Usage>();
  private readonly hears = new Map<string, (params: Fields) => void>([
    ["account/rateLimits/updated", (params) => this.planPushed(params)],
    ["account/updated", () => this.accountChanged()],
    ["thread/tokenUsage/updated", (params) => this.tokensCounted(params)],
    ["turn/started", (params) => this.turnStarted(params)],
    ["turn/completed", (params) => this.turnCompleted(params)],
    ["item/started", (params) => this.itemStarted(fieldsOf(params.item), params)],
    ["item/completed", (params) => this.itemCompleted(fieldsOf(params.item), params)],
    ["item/agentMessage/delta", (params) => this.speechStreamed(params)],
    ["item/reasoning/summaryTextDelta", (params) => this.thoughtStreamed(params)],
    ["item/commandExecution/outputDelta", (params) => this.outputStreamed(params)],
    ["model/rerouted", (params) => this.modelChanged(params)],
  ]);

  private constructor(private readonly opening: LinkOpening) {
    this.mode = new FollowedMode((method, params) => this.ask(method, params), opening.cwd);
    this.modeNotHad = new ModeNotHad(codexDialect.label, (text) => opening.stage.noticed(text));
  }

  get session(): string {
    return this.thread;
  }

  working(): boolean {
    return this.active !== undefined;
  }

  leftRunning(): boolean {
    return this.items.size > 0;
  }

  helpersOut(): number {
    return 0;
  }

  async stopHelpers(): Promise<boolean> {
    return false;
  }

  async say(words: OutsideWords, settings: TurnSettings): Promise<void> {
    const active = new ActiveTurn();
    this.active = active;
    const { mode } = settings;
    if (mode !== undefined && modeHad(mode) === undefined) this.modeNotHad.say(mode);
    try {
      // A turn is counted as paid for by the account that was signed in when it began, so a
      // change of account still being read is waited for first.
      await this.accountRead;
      const started = await this.ask("turn/start", {
        threadId: this.thread,
        input: inputOf(words),
        ...modelOf(settings),
        ...(settings.effort !== undefined && { effort: settings.effort }),
        ...(await this.mode.changeTo(settings.mode)),
      });
      this.mode.follows(settings.mode);
      active.named(textIn(fieldsOf(fieldsOf(started).turn), "id"));
    } catch (cause) {
      if (this.active === active) this.active = undefined;
      active.over();
      throw cause;
    }
  }

  async steer(words: OutsideWords): Promise<boolean> {
    const active = this.active;
    const expectedTurnId = await active?.id;
    if (expectedTurnId === undefined || this.active !== active) return false;
    try {
      await this.ask("turn/steer", {
        threadId: this.thread,
        input: inputOf(words),
        expectedTurnId,
      });
      return true;
    } catch (cause) {
      if (cause instanceof PeerRefusalError) return false;
      throw cause;
    }
  }

  async interrupt(): Promise<void> {
    const active = this.active;
    const turnId = await active?.id;
    if (active === undefined || turnId === undefined) return;
    this.peer.request("turn/interrupt", { threadId: this.thread, turnId }).catch(() => undefined);
    await active.ended;
  }

  close(): Promise<void> {
    return this.program.close();
  }

  kill(): Promise<void> {
    return this.program.kill();
  }

  private async connect(): Promise<void> {
    const { opening } = this;
    const { peer, program } = await connected(
      opening,
      {
        noticed: (method, params) => this.hears.get(method)?.(fieldsOf(params)),
        asked: (method, params) => this.asked(method, fieldsOf(params)),
      },
      opening.signal,
      (reason) => {
        this.finishTurn();
        opening.ended(reason);
      },
    );
    this.peer = peer;
    this.program = program;
    const account = this.readAccount();
    try {
      this.thread =
        opening.resume === undefined ? await this.begin() : await this.resume(opening.resume);
      await account;
    } catch (cause) {
      await program.kill().catch(() => undefined);
      opening.signal.throwIfAborted();
      throw cause;
    }
  }

  private async begin(): Promise<string> {
    const { instructions, tools, cwd, settings } = this.opening;
    const answer = await this.ask("thread/start", {
      cwd,
      ...modelOf(settings),
      ...openedIn(settings.mode),
      ephemeral: false,
      developerInstructions: instructions,
      dynamicTools: tools.map(offered),
    });
    const thread = textIn(fieldsOf(fieldsOf(answer).thread), "id");
    if (thread === undefined) throw new Error("Codex opened no conversation");
    this.mode.opened(settings.mode, answer);
    return thread;
  }

  private async resume(threadId: string): Promise<string> {
    const { instructions, cwd, settings } = this.opening;
    try {
      await this.ask("thread/resume", {
        threadId,
        cwd,
        ...modelOf(settings),
        ...openedIn(settings.mode),
        developerInstructions: instructions,
        excludeTurns: true,
      });
      this.mode.resumed(settings.mode);
      return threadId;
    } catch (cause) {
      if (!(cause instanceof PeerRefusalError)) throw cause;
      if (heldElsewhere.test(cause.message)) throw new Error(openElsewhere);
      throw new SessionUnknownError(threadId);
    }
  }

  private accountChanged(): void {
    this.accountRead = this.readAccount();
  }

  private async readAccount(): Promise<void> {
    this.billed = await this.ask("account/read", { refreshToken: false }).then(
      billedIn,
      () => "unknown" as const,
    );
  }

  private ask(method: string, params: Fields | null): Promise<unknown> {
    return this.peer.request(method, params, this.opening.answerMs);
  }

  private asked(method: string, params: Fields): PeerAnswer {
    switch (method) {
      case "item/commandExecution/requestApproval":
        return this.commandAsked(params);
      case "item/fileChange/requestApproval":
        return this.changeAsked(params);
      case "item/permissions/requestApproval":
        return this.accessAsked(params);
      case "item/tool/requestUserInput":
        return this.questionAsked(params);
      case "item/tool/call":
        return this.toolCalled(params);
      case "mcpServer/elicitation/request":
        return this.serverAsked(params);
      default:
        return undefined;
    }
  }

  private commandAsked(params: Fields): Promise<unknown> {
    const itemId = textIn(params, "itemId") ?? "";
    const approval = textIn(params, "approvalId");
    const network = fieldsOf(params.networkApprovalContext);
    const command = withoutShell(textIn(params, "command") ?? "");
    const host = textIn(network, "host");
    return this.decided(params, commandAnswers(params), (request) => {
      if (host !== undefined) {
        const args = { host, protocol: network.protocol, command };
        return this.permitApart(`${itemId}.network`, "network", args, request);
      }
      if (params.kind === "writeStdin") {
        const id = approval ?? `${itemId}.input`;
        return this.permitApart(id, "terminal_input", { command }, request);
      }
      if (approval === undefined && this.items.has(itemId)) return this.permitItem(itemId, request);
      const asked = commandIn(params, this.opening.cwd);
      const call = commandCall(approval ?? itemId, asked, this.opening.place);
      return this.permitCall({ ...call, untold: true }, request);
    });
  }

  private changeAsked(params: Fields): Promise<unknown> {
    const itemId = textIn(params, "itemId") ?? "";
    return this.decided(params, changeAnswers(params), (request) => {
      if (this.items.has(itemId)) return this.permitItem(itemId, request);
      const root = textIn(params, "grantRoot");
      const asked = root === undefined ? {} : { root };
      return this.permitApart(`${itemId}.change`, "file_change", asked, request);
    });
  }

  private async decided(
    params: Fields,
    answers: readonly CodexAnswer[],
    asking: (request: OutsideRequest) => Promise<Permit>,
  ): Promise<Fields> {
    const tellAfterwards = this.feedbackFor(params);
    const permit = await asking(requestOf(params, answers));
    if (!permit.allowed) tellAfterwards(permit.told);
    return { decision: decisionFor(permit, answers) };
  }

  private async accessAsked(params: Fields): Promise<Fields> {
    const tellAfterwards = this.feedbackFor(params);
    const wanted = fieldsOf(params.permissions);
    const id = `${textIn(params, "itemId") ?? "turn"}.access`;
    const answers = accessAnswers();
    const permit = await this.permitApart(id, "access", wanted, requestOf(params, answers));
    if (!permit.allowed) {
      tellAfterwards(permit.told);
      return { permissions: {}, scope: "turn" };
    }
    const granted = Object.entries(wanted).filter(([, each]) => each !== null);
    const picked = answers.find((answer) => answer.id === permit.choice);
    return { permissions: Object.fromEntries(granted), scope: picked?.sends ?? "turn" };
  }

  private async questionAsked(params: Fields): Promise<Fields> {
    const tellAfterwards = this.feedbackFor(params);
    const asked = listIn(params, "questions").map(fieldsOf);
    if (asked.some(({ isSecret }) => isSecret === true)) {
      tellAfterwards(neverSecrets);
      return { answers: {} };
    }
    const id = `${textIn(params, "itemId") ?? "turn"}.question`;
    const permit = await this.opening.stage.question(id, asked.map(questionOf));
    if (permit.allowed) return { answers: vendorAnswers(permit.answers) };
    tellAfterwards(permit.told);
    return { answers: {} };
  }

  private async toolCalled(params: Fields): Promise<Fields> {
    const name = textIn(params, "tool") ?? "";
    if (!this.opening.tools.some((tool) => tool.name === name)) {
      return toolAnswer(`there is no tool named ${name} here`, false);
    }
    const id = textIn(params, "callId") ?? name;
    const { output, isError } = await this.opening.stage.run(id, name, params.arguments ?? {});
    return toolAnswer(output, !isError);
  }

  private async serverAsked(params: Fields): Promise<Fields> {
    const server = textIn(params, "serverName") ?? "a server";
    const message = textIn(params, "message") ?? "";
    if (params.mode !== "form" || hasFields(params.requestedSchema)) {
      this.opening.stage.noticed(
        `the ${server} server of Codex asked for something that cannot be filled in here, so it was declined: ${message}`,
      );
      return serverAnswer(false);
    }
    const tellAfterwards = this.feedbackFor(params);
    const permit = await this.permitApart(`${server}.${crypto.randomUUID()}`, `${server}__asks`, {
      message,
    });
    if (!permit.allowed) tellAfterwards(permit.told);
    return serverAnswer(permit.allowed);
  }

  private permitItem(itemId: string, request: OutsideRequest): Promise<Permit> {
    return this.opening.stage.permit(this.items.get(itemId) ?? [itemId], request);
  }

  private permitApart(
    id: string,
    name: string,
    args: unknown,
    request?: OutsideRequest,
  ): Promise<Permit> {
    return this.permitCall({ id, name, arguments: args, changes: true, untold: true }, request);
  }

  private async permitCall(call: VendorCall, request?: OutsideRequest): Promise<Permit> {
    const { stage } = this.opening;
    stage.started(call);
    const permit = await stage.permit([call.id], request);
    stage.finished(call.id, { output: "", isError: false, ran: permit.allowed });
    return permit;
  }

  private feedbackFor(params: Fields): (text: string) => void {
    const active = this.active;
    return (text) => {
      if (text === "" || active === undefined) return;
      setImmediate(() => {
        if (this.active !== active || !this.isOurs(params)) return;
        void this.steer({ text, images: [] }).catch(() => undefined);
      });
    };
  }

  private itemStarted(item: Fields, params: Fields): void {
    const id = textIn(item, "id");
    if (id === undefined || !this.isOurs(params, "or a helper")) return;
    this.followHelpers(item);
    const untold = textIn(params, "threadId") !== this.thread;
    const calls = this.callsOf(id, item).map((call) => (untold ? { ...call, untold } : call));
    if (calls.length === 0) return;
    this.items.set(
      id,
      calls.map((call) => call.id),
    );
    for (const call of calls) this.opening.stage.started(call);
  }

  private itemCompleted(item: Fields, params: Fields): void {
    const id = textIn(item, "id");
    if (id === undefined || !this.isOurs(params, "or a helper")) return;
    if (!this.items.has(id)) this.itemStarted(item, params);
    this.followHelpers(item);
    if (textIn(params, "threadId") === this.thread) this.sayTheRest(id, item);
    for (const call of this.items.get(id) ?? []) {
      this.opening.stage.finished(call, resultOf(item));
    }
    this.items.delete(id);
  }

  private callsOf(id: string, item: Fields): VendorCall[] {
    const { place, cwd } = this.opening;
    switch (item.type) {
      case "commandExecution":
        return [commandCall(id, commandIn(item, cwd), place)];
      case "fileChange":
        return fileCalls(id, listIn(item, "changes").flatMap(changeOf), place);
      case "mcpToolCall":
        return [
          serverCall(id, {
            server: textIn(item, "server") ?? "server",
            tool: textIn(item, "tool") ?? "tool",
            args: item.arguments,
            onlyReads: item.readOnlyHint === true,
          }),
        ];
      case "webSearch":
        return [{ id, name: "web_search", arguments: { query: item.query ?? "" }, changes: false }];
      case "imageView":
        return [{ id, name: "read", arguments: { path: item.path }, changes: false }];
      default:
        return [];
    }
  }

  private planPushed({ rateLimits }: Fields): void {
    this.opening.planRead(planOf([rateLimits]));
  }

  private modelChanged(params: Fields): void {
    if (!this.isOurs(params)) return;
    const { fromModel, toModel } = params;
    this.opening.stage.noticed(`Codex moved this turn from ${fromModel} to ${toModel}`);
  }

  private speechStreamed(params: Fields): void {
    this.streamed(params, "", (text, piece) => this.opening.stage.said(text, piece));
  }

  private thoughtStreamed(params: Fields): void {
    const part = `#${numberIn(params, "summaryIndex") ?? 0}`;
    this.streamed(params, part, (text, piece) => this.opening.stage.thought(text, piece));
  }

  private outputStreamed(params: Fields): void {
    this.streamed(params, "", (text, piece) => this.opening.stage.printed(piece, text));
  }

  private streamed(
    params: Fields,
    part: string,
    tell: (text: string, piece: string) => void,
  ): void {
    const id = textIn(params, "itemId");
    const text = textIn(params, "delta");
    if (id === undefined || text === undefined || !this.isOurs(params)) return;
    const piece = `${id}${part}`;
    this.heard.set(piece, (this.heard.get(piece) ?? 0) + text.length);
    tell(text, piece);
  }

  private sayTheRest(id: string, item: Fields): void {
    const { stage } = this.opening;
    if (item.type === "agentMessage") {
      stage.said((textIn(item, "text") ?? "").slice(this.heard.get(id) ?? 0), id);
      this.heard.delete(id);
    }
    if (item.type !== "reasoning") return;
    for (const [index, summary] of listIn(item, "summary").entries()) {
      const piece = `${id}#${index}`;
      if (typeof summary === "string") {
        stage.thought(summary.slice(this.heard.get(piece) ?? 0), piece);
      }
      this.heard.delete(piece);
    }
  }

  private tokensCounted(params: Fields): void {
    const counted = fieldsOf(params.tokenUsage);
    const usage = usageOf(fieldsOf(counted.last), this.billed);
    const helper = this.helpers.get(textIn(params, "threadId") ?? "");
    if (helper !== undefined) {
      this.helpers.set(textIn(params, "threadId") ?? "", addUsage(helper, usage));
      return;
    }
    const total = numberIn(fieldsOf(counted.total), "totalTokens");
    if (!this.isOurs(params) || total === this.countedTokens) return;
    this.countedTokens = total;
    this.opening.stage.replied(usage);
  }

  private turnStarted(params: Fields): void {
    if (textIn(params, "threadId") !== this.thread) return;
    this.active?.named(textIn(fieldsOf(params.turn), "id"));
  }

  private turnCompleted(params: Fields): void {
    const turn = fieldsOf(params.turn);
    const thread = textIn(params, "threadId") ?? "";
    if (this.helpers.has(thread)) {
      this.helperDone(thread, helperOutcome(turn.status));
      return;
    }
    if (!this.isOurs({ threadId: thread, turnId: turn.id })) return;
    this.finishTurn();
    this.opening.stage.ended(endingOf(turn));
  }

  private finishTurn(): void {
    const active = this.active;
    this.active = undefined;
    for (const helper of [...this.helpers.keys()]) this.helperDone(helper, "completed");
    this.heard.clear();
    active?.over();
  }

  private followHelpers(item: Fields): void {
    if (item.type === "subAgentActivity") {
      const helper = textIn(item, "agentThreadId") ?? "";
      if (item.kind === "started") this.helperSeen(helper, textIn(item, "agentPath"));
      if (item.kind === "completed" || item.kind === "interrupted") {
        this.helperDone(helper, item.kind);
      }
    }
    if (item.type !== "collabAgentToolCall") return;
    if (item.tool === "spawnAgent") {
      for (const helper of listIn(item, "receiverThreadIds")) {
        this.helperSeen(String(helper), textIn(item, "prompt"));
      }
    }
    for (const [helper, state] of Object.entries(fieldsOf(item.agentsStates))) {
      const { status } = fieldsOf(state);
      if (!stillAtWork.has(String(status))) this.helperDone(helper, helperOutcome(status));
    }
  }

  private helperSeen(helper: string, about: string | undefined): void {
    if (helper === "" || this.helpers.has(helper) || this.active === undefined) return;
    this.helpers.set(helper, nothingSpent);
    this.opening.stage.helperStarted(helper, childTitleOf(about ?? "") || "a helper of Codex");
  }

  private helperDone(helper: string, outcome: ChildOutcome): void {
    const usage = this.helpers.get(helper);
    if (usage === undefined) return;
    this.helpers.delete(helper);
    this.opening.stage.helperFinished(helper, outcome, usage);
  }

  private isOurs(params: Fields, reach?: "or a helper"): boolean {
    const thread = textIn(params, "threadId") ?? "";
    if (reach !== undefined && this.helpers.has(thread)) return true;
    if (thread !== this.thread || this.active === undefined) return false;
    return this.active.is(textIn(params, "turnId"));
  }
}

class ActiveTurn {
  readonly id: Promise<string | undefined>;
  readonly ended: Promise<void>;
  private known: string | undefined;
  private name: (id: string | undefined) => void = () => undefined;
  private end: () => void = () => undefined;

  constructor() {
    this.id = new Promise((resolve) => {
      this.name = resolve;
    });
    this.ended = new Promise((resolve) => {
      this.end = resolve;
    });
  }

  named(id: string | undefined): void {
    this.known ??= id;
    this.name(this.known);
  }

  is(turnId: string | undefined): boolean {
    return this.known !== undefined && (turnId === undefined || turnId === this.known);
  }

  over(): void {
    this.name(undefined);
    this.end();
  }
}

interface Connected {
  readonly peer: RequestPeer;
  readonly program: RunningProgram;
  readonly version: string | undefined;
}

const silentHandlers: PeerHandlers = { noticed: () => undefined, asked: () => undefined };

const stillAtWork = new Set(["pendingInit", "running"]);

const heldElsewhere = /in use|lock|another (?:client|process|app)|already (?:open|loaded)/i;

const openElsewhere =
  "this conversation is open in another Codex window · close it there and send your message again";

const neverSecrets =
  "Secrets are never asked for here. Go on without it, or tell the keeper in words what they need to set up themselves.";

async function connected(
  looking: LinkLooking,
  handlers: PeerHandlers,
  signal?: AbortSignal,
  ended: (reason: Error) => void = () => undefined,
): Promise<Connected> {
  signal?.throwIfAborted();
  let program: RunningProgram | undefined;
  const peer = new RequestPeer((message) => program?.send(message), handlers);
  program = await RunningProgram.start(
    looking.command,
    { cwd: looking.cwd, args: ["app-server"], notice: looking.notice },
    {
      heard: (message) => peer.take(message),
      ended: (reason) => {
        peer.close(reason);
        ended(reason);
      },
    },
  );
  const started = program;
  const cut = () => {
    peer.close(new Error("stopped before it began"));
    void started.kill().catch(() => undefined);
  };
  signal?.addEventListener("abort", cut, { once: true });
  try {
    const hello = fieldsOf(await peer.request("initialize", introduction, looking.answerMs));
    peer.notify("initialized");
    const version = /\/(\d[^\s]*)/.exec(textIn(hello, "userAgent") ?? "")?.[1];
    return { peer, program: started, version };
  } catch (cause) {
    await started.kill().catch(() => undefined);
    signal?.throwIfAborted();
    throw cause;
  } finally {
    signal?.removeEventListener("abort", cut);
  }
}

const introduction = {
  clientInfo: { name: "keywork", title: "keywork", version: engineVersion },
  capabilities: { experimentalApi: true },
};
