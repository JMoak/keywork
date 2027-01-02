import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import type { FakeHelper, FakeScript, FakeStep } from "./outside-script.ts";

type Json = Record<string, unknown>;

const dir = process.argv[2] ?? ".";
const heardPath = join(dir, "heard.jsonl");
const pidsPath = join(dir, "pids");
const threadsPath = join(dir, "threads.json");

const waiting = new Map<number, (answer: Json) => void>();
let nextRequest = 0;
let thread: { id: string; cwd: string } | undefined;
let turn:
  | { id: string; steered: string[]; onSteer?: () => void; stop: AbortController }
  | undefined;
let totalTokens = 0;
let signedInAs: Json | undefined;
let accountSaidAfterMs = 0;
let itemCount = 0;

const ownStanding = {
  approvalPolicy: "on-request",
  sandbox: { type: "workspaceWrite", writableRoots: ["/own"], networkAccess: true },
};

const rateLimits: Json = {
  limitId: "codex",
  limitName: null,
  normalModelSlug: null,
  primary: { usedPercent: 85, windowDurationMins: 10_080, resetsAt: 4_102_444_800 },
  secondary: null,
  planType: "pro",
};

main();

function main(): void {
  if (process.argv[3] !== "app-server") process.exit(64);
  appendFileSync(pidsPath, `${process.pid}\n`);
  let held = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    const lines = (held + chunk).split("\n");
    held = lines.pop() ?? "";
    for (const line of lines) hear(JSON.parse(line) as Json);
  });
  process.stdin.on("end", () => {
    if (script().staysAfterGoodbye !== true) process.exit(0);
    setInterval(() => undefined, 1_000);
  });
}

function script(): FakeScript {
  return JSON.parse(readFileSync(join(dir, "script.json"), "utf8")) as FakeScript;
}

function hear(message: Json): void {
  appendFileSync(heardPath, `${JSON.stringify(message)}\n`);
  if (typeof message.method !== "string") {
    waiting.get(message.id as number)?.(message);
    waiting.delete(message.id as number);
    return;
  }
  const { silent = [], refuses = {} } = script();
  if (silent.includes(message.method)) return;
  const refusal = refuses[message.method];
  if (refusal !== undefined) {
    send({ id: message.id, error: { code: -32_600, message: refusal } });
    return;
  }
  if (
    message.method === "configRequirements/read" &&
    message.params !== undefined &&
    message.params !== null
  ) {
    send({ id: message.id, error: { code: -32_602, message: "expected no parameters" } });
    return;
  }
  handle(message.method, message.id, (message.params ?? {}) as Json);
}

function handle(method: string, id: unknown, params: Json): void {
  if (method === "turn/start") startTurn(id);
  else if (method === "turn/steer") steer(params, id);
  else if (method === "thread/resume") resume(String(params.threadId), String(params.cwd), id);
  else if (method === "account/read" && accountSaidAfterMs > 0) {
    setTimeout(() => send({ id, ...answerTo(method, params) }), accountSaidAfterMs);
  } else if (method !== "initialized") send({ id, ...answerTo(method, params) });
  if (method === "initialize") {
    send({ method: "remoteControl/status/changed", params: { status: "disabled" } });
  }
  if (method === "turn/interrupt" && script().deaf !== true) turn?.stop.abort();
}

function answerTo(method: string, params: Json): Json {
  switch (method) {
    case "initialize":
      return { result: { userAgent: "keywork/0.145.0 (Fake 1.0) unknown", codexHome: "/private" } };
    case "account/read":
      return { result: { account: accountHere(), requiresOpenaiAuth: true } };
    case "account/rateLimits/read":
      return {
        result: { rateLimits, rateLimitsByLimitId: script().limits ?? { codex: rateLimits } },
      };
    case "model/list":
      return { result: modelPage(params.cursor) };
    case "thread/start":
      if (params.ephemeral === true) return { result: { thread: { id: "aside" }, ...ownStanding } };
      thread = { id: `thread-${process.pid}-${Date.now()}`, cwd: String(params.cwd) };
      remember(thread.id);
      return { result: { thread: { id: thread.id }, ...ownStanding } };
    case "config/read":
      return { result: { config: script().settings ?? {}, origins: {} } };
    case "configRequirements/read":
      return { result: { requirements: script().requirements ?? null } };
    case "turn/interrupt":
      return { result: {} };
    default:
      return { error: { code: -32_601, message: `unknown method ${method}` } };
  }
}

function accountHere(): Json | null {
  const { signedOut, account } = script();
  if (signedOut === true) return null;
  if (signedInAs !== undefined) return signedInAs;
  return account === undefined
    ? { type: "chatgpt", email: "keeper@example.com", planType: "pro" }
    : account;
}

function resume(threadId: string, cwd: string, id: unknown): void {
  if (!known().includes(threadId)) {
    send({ id, error: { code: -32_600, message: `no rollout found for thread id ${threadId}` } });
    return;
  }
  thread = { id: threadId, cwd };
  send({ id, result: { thread: { id: threadId } } });
  send({
    method: "thread/tokenUsage/updated",
    params: { threadId, turnId: "an-earlier-turn", tokenUsage: tokens(900, 90, 9) },
  });
}

function startTurn(id: unknown): void {
  const ordinal = turnsHeard() - 1;
  const steps = script().turns[ordinal] ?? [{ say: "ok" }, { usage: [10, 0, 1] }];
  turn = { id: `turn-${process.pid}-${ordinal}`, steered: [], stop: new AbortController() };
  send({ id, result: { turn: { id: turn.id, status: "inProgress" } } });
  tell("turn/started", { turn: { id: turn.id } });
  void perform(steps);
}

function steer(params: Json, id: unknown): void {
  if (turn === undefined || params.expectedTurnId !== turn.id || script().unsteerable === true) {
    send({ id, error: { code: -32_600, message: "no active turn to steer" } });
    return;
  }
  const [first] = params.input as Json[];
  turn.steered.push(String(first?.text));
  send({ id, result: { turnId: turn.id } });
  turn.onSteer?.();
}

async function perform(steps: readonly FakeStep[]): Promise<void> {
  const ours = turn;
  if (ours === undefined) return;
  const stopped = new Promise<"stopped">((done) =>
    ours.stop.signal.addEventListener("abort", () => done("stopped"), { once: true }),
  );
  let ending: Json = { status: "completed", error: null };
  for (const step of steps) {
    if ("fail" in step) {
      ending = {
        status: "failed",
        error: { message: step.fail, codexErrorInfo: step.info ?? "other" },
      };
      break;
    }
    if ((await Promise.race([play(step), stopped])) === "stopped" || ours.stop.signal.aborted) {
      ending = { status: "interrupted", error: null };
      break;
    }
  }
  tell("turn/completed", { turn: { id: ours.id, items: [], ...ending } });
  turn = undefined;
}

async function play(step: FakeStep): Promise<unknown> {
  if ("say" in step) return speak("agentMessage", step.say);
  if ("think" in step) return think(step.think);
  if ("command" in step) return runCommand(step);
  if ("files" in step) return changeFiles(step);
  if ("tool" in step) return callTool(step.tool, step.args);
  if ("questions" in step) {
    return request("item/tool/requestUserInput", { itemId: newId(), questions: step.questions });
  }
  if ("access" in step) {
    return request("item/permissions/requestApproval", {
      itemId: newId(),
      reason: "it needs more room",
      permissions: step.access,
    });
  }
  if ("server" in step) return callServer(step);
  if ("elicit" in step) {
    return request("mcpServer/elicitation/request", {
      serverName: "helper-server",
      mode: "form",
      message: step.elicit,
      requestedSchema: { type: "object", properties: step.fields ?? {} },
    });
  }
  if ("usage" in step) return countTokens(step.usage, thread?.id, turn?.id);
  if ("pushLimits" in step) {
    send({ method: "account/rateLimits/updated", params: { rateLimits: step.pushLimits } });
    return undefined;
  }
  if ("signsIn" in step) {
    signedInAs = step.signsIn;
    accountSaidAfterMs = step.saysAfterMs ?? 0;
    send({ method: "account/updated", params: { authMode: null, planType: null } });
    return undefined;
  }
  if ("request" in step) return request(step.request, {});
  if ("raw" in step) return process.stdout.write(step.raw);
  if ("flood" in step) return process.stdout.write("x".repeat(step.flood));
  if ("helper" in step) return sendHelper(step.helper);
  if ("grandchild" in step) return startGrandchild();
  if ("exit" in step) return leave(step.exit, step.stderr);
  if ("until" in step) return step.until === "steered" ? steered() : new Promise(() => undefined);
  return undefined;
}

async function speak(type: string, text: string): Promise<void> {
  const id = newId();
  started({ type, id, text: "" });
  const middle = Math.ceil(text.length / 2);
  for (const delta of [text.slice(0, middle), text.slice(middle)]) {
    tell("item/agentMessage/delta", { itemId: id, delta });
  }
  completed({ type, id, text });
}

async function think(text: string): Promise<void> {
  const id = newId();
  started({ type: "reasoning", id, summary: [], content: [] });
  tell("item/reasoning/summaryTextDelta", { itemId: id, delta: text, summaryIndex: 0 });
  completed({ type: "reasoning", id, summary: [text], content: [] });
}

async function runCommand(step: Extract<FakeStep, { command: string }>): Promise<void> {
  const id = newId();
  const cwd = step.in ?? thread?.cwd;
  const command = `/bin/bash -lc '${step.command}'`;
  const commandActions = [
    { type: step.reads === true ? "read" : "unknown", command: step.command },
  ];
  const item = { type: "commandExecution", id, command, cwd, commandActions };
  started({ ...item, status: "inProgress", aggregatedOutput: null, exitCode: null });
  const allowed =
    step.asks === false ||
    (await allowedBy("item/commandExecution/requestApproval", {
      itemId: id,
      reason: step.because ?? null,
      ...(step.offers !== undefined && { availableDecisions: step.offers }),
      ...(step.likeThis !== undefined && { proposedExecpolicyAmendment: step.likeThis }),
      ...(step.host === undefined
        ? { command, cwd, commandActions }
        : {
            networkApprovalContext: { host: step.host, protocol: "https" },
            proposedNetworkPolicyAmendments: [{ host: step.host, action: "allow" }],
          }),
    }));
  if (!allowed) {
    completed({ ...item, status: "declined", aggregatedOutput: null, exitCode: null });
    return;
  }
  const output = step.prints ?? "";
  if (output !== "") tell("item/commandExecution/outputDelta", { itemId: id, delta: output });
  if (step.leftOpen === true) return;
  const exitCode = step.exitCode ?? 0;
  const status = exitCode === 0 ? "completed" : "failed";
  completed({ ...item, status, aggregatedOutput: output, exitCode });
}

async function changeFiles(step: Extract<FakeStep, { files: unknown }>): Promise<void> {
  const { files } = step;
  const id = newId();
  const changes = files.map(({ path, kind, diff, movedTo }) => ({
    path,
    kind: kind === "update" ? { type: kind, move_path: movedTo ?? null } : { type: kind },
    diff,
  }));
  const shown = step.unseen === true ? [] : changes;
  started({ type: "fileChange", id, changes: shown, status: "inProgress" });
  const allowed =
    step.asks === false ||
    (await allowedBy("item/fileChange/requestApproval", {
      itemId: id,
      reason: step.because ?? null,
      ...(step.root !== undefined && { grantRoot: step.root }),
    }));
  if (allowed) {
    for (const { path, kind, diff } of files) {
      if (kind === "add") writeFileSync(resolve(thread?.cwd ?? dir, path), diff);
    }
  }
  completed({ type: "fileChange", id, changes, status: allowed ? "completed" : "declined" });
}

async function callTool(tool: string, args: unknown): Promise<void> {
  const id = newId();
  const item = { type: "dynamicToolCall", id, tool, arguments: args };
  started({ ...item, status: "inProgress" });
  const answer = await request("item/tool/call", { callId: id, tool, arguments: args });
  const { success } = (answer.result ?? {}) as Json;
  completed({ ...item, status: success === true ? "completed" : "failed", success });
}

async function callServer(step: Extract<FakeStep, { server: string }>): Promise<void> {
  const id = newId();
  const item = { type: "mcpToolCall", id, server: step.server, tool: step.does, arguments: {} };
  started({ ...item, status: "inProgress", readOnlyHint: null, result: null, error: null });
  const result = { content: [{ type: "text", text: "the server did it" }] };
  completed({ ...item, status: "completed", readOnlyHint: null, result, error: null });
}

async function sendHelper(helper: FakeHelper): Promise<void> {
  const threadId = `helper-${newId()}`;
  const activity = { type: "subAgentActivity", agentThreadId: threadId, agentPath: helper.name };
  completed({ ...activity, id: newId(), kind: "started" });
  const turnId = `${threadId}-turn`;
  if (helper.command !== undefined) {
    const id = newId();
    const command = helper.command;
    const item = { type: "commandExecution", id, command, cwd: thread?.cwd, commandActions: [] };
    send({ method: "item/started", params: { threadId, turnId, item } });
    await request("item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: id,
      command,
    });
  }
  if (helper.usage !== undefined) countTokens(helper.usage, threadId, turnId);
  send({
    method: "turn/completed",
    params: { threadId, turn: { id: turnId, status: "completed", error: null } },
  });
}

function countTokens(
  [input, cached, output]: readonly [number, number, number],
  threadId: string | undefined,
  turnId: string | undefined,
): void {
  const tokenUsage = tokens(input, cached, output);
  send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage } });
}

function tokens(input: number, cached: number, output: number): Json {
  totalTokens += input + output;
  return {
    total: { totalTokens },
    last: {
      totalTokens: input + output,
      inputTokens: input,
      cachedInputTokens: cached,
      cacheWriteInputTokens: 0,
      outputTokens: output,
      reasoningOutputTokens: 0,
    },
  };
}

function startGrandchild(): Promise<void> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  appendFileSync(pidsPath, `${child.pid}\n`);
  return Promise.resolve();
}

function leave(code: number, stderr: string | undefined): Promise<never> {
  if (stderr !== undefined) process.stderr.write(stderr);
  setTimeout(() => process.exit(code), 20);
  return new Promise(() => undefined);
}

function steered(): Promise<void> {
  const ours = turn;
  if (ours === undefined || ours.steered.length > 0) return Promise.resolve();
  return new Promise((done) => {
    ours.onSteer = done;
  });
}

async function allowedBy(method: string, params: Json): Promise<boolean> {
  const { result } = await request(method, params);
  const { decision } = (result ?? {}) as Json;
  if (decision === "cancel") turn?.stop.abort();
  return decision !== "cancel" && decision !== "decline";
}

function request(method: string, params: Json): Promise<Json> {
  const id = nextRequest++;
  return new Promise((answered) => {
    waiting.set(id, answered);
    send({ id, method, params: { threadId: thread?.id, turnId: turn?.id, ...params } });
  });
}

function started(item: Json): void {
  tell("item/started", { item });
}

function completed(item: Json): void {
  tell("item/completed", { item });
}

function tell(method: string, params: Json): void {
  send({ method, params: { threadId: thread?.id, turnId: turn?.id, ...params } });
}

function send(message: Json): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function newId(): string {
  itemCount += 1;
  return `item-${itemCount}`;
}

function modelPage(cursor: unknown): Json {
  const model = (id: string, hidden = false) => ({
    id,
    model: id,
    displayName: id.toUpperCase(),
    description: `about ${id}`,
    hidden,
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "low",
    isDefault: id === "gpt-first",
  });
  return cursor === "second"
    ? { data: [model("gpt-second")], nextCursor: null }
    : { data: [model("gpt-first"), model("gpt-unlisted", true)], nextCursor: "second" };
}

function turnsHeard(): number {
  return readFileSync(heardPath, "utf8").split('"method":"turn/start"').length - 1;
}

function known(): string[] {
  return existsSync(threadsPath) ? (JSON.parse(readFileSync(threadsPath, "utf8")) as string[]) : [];
}

function remember(threadId: string): void {
  writeFileSync(threadsPath, JSON.stringify([...known(), threadId]));
}
