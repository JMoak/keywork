import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import type {
  ClaudeAsk,
  ClaudeCount,
  ClaudeHelper,
  ClaudeScript,
  ClaudeStep,
  ClaudeTool,
} from "./outside-claude-script.ts";

type Json = Record<string, unknown>;

const [, , dir = ".", ...args] = process.argv;
const heardPath = join(dir, "heard.jsonl");
const pidsPath = join(dir, "pids");
const startsPath = join(dir, "starts.jsonl");
const sessionsPath = join(dir, "sessions.json");
const turnsPath = join(dir, "turns");

const session = flag("--resume") ?? flag("--session-id") ?? crypto.randomUUID();
const waiting = new Map<string, (answer: Json) => void>();
const queue: Queued[] = [];
let model = flag("--model") ?? "claude-wide-3";
let mode = startingMode();
let lentServers: readonly unknown[] = [];
let lentTools: string[] = [];
let nextRequest = 0;
let blockCount = 0;
let turn: Turn | undefined;
let open: OpenMessage | undefined;

interface Queued {
  readonly uuid: unknown;
  readonly content: unknown;
}

interface Turn {
  readonly stop: AbortController;
  onSteer?: () => void;
  lastWords: string;
}

interface OpenMessage {
  readonly id: string;
  blocks: number;
  readonly parent: string | null;
}

main();

function main(): void {
  if (args.includes("--version")) {
    process.stdout.write("1.2.3 (Claude Code)\n");
    return;
  }
  appendFileSync(pidsPath, `${process.pid}\n`);
  appendFileSync(startsPath, `${JSON.stringify(started())}\n`);
  if (lostSession()) return;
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

function started(): Json {
  const file = flag("--append-system-prompt-file");
  return {
    args,
    ...(file !== undefined && { appended: readFileSync(file, "utf8") }),
    named: Object.keys(process.env).filter((name) => /^(claude|anthropic)/i.test(name)),
  };
}

function lostSession(): boolean {
  const wanted = flag("--resume");
  if (wanted === undefined || sessions().includes(wanted)) return false;
  const why = `No conversation found with session ID: ${wanted}`;
  if (script().lostSessionSaid === "on stderr") process.stderr.write(why);
  else send({ type: "result", subtype: "error_during_execution", is_error: true, errors: [why] });
  process.exitCode = 1;
  return true;
}

function startingMode(): string {
  const asked = flag("--permission-mode");
  if (asked === undefined) return script().startsIn ?? "default";
  const allowed = args.includes("--allow-dangerously-skip-permissions");
  if (asked === "bypassPermissions" && (!allowed || script().forbidsBypass === true)) {
    return "default";
  }
  return asked === "manual" ? "default" : asked;
}

function flag(name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

function script(): ClaudeScript {
  return JSON.parse(readFileSync(join(dir, "script.json"), "utf8")) as ClaudeScript;
}

function hear(line: Json): void {
  appendFileSync(heardPath, `${JSON.stringify(line)}\n`);
  if (line.type === "control_response") {
    const response = line.response as Json;
    waiting.get(String(response.request_id))?.(response);
    waiting.delete(String(response.request_id));
  }
  if (line.type === "control_request") asked(line.request_id, line.request as Json);
  if (line.type === "user") said(line);
}

function asked(id: unknown, request: Json): void {
  const subtype = String(request.subtype);
  const { silent = [], unsupported = [] } = script();
  if (silent.includes(subtype)) return;
  const refusal = unsupported.includes(subtype) ? unsupportedOf(subtype) : refusalOf(request);
  if (refusal !== undefined) {
    send({
      type: "control_response",
      response: { subtype: "error", request_id: id, error: refusal },
    });
    return;
  }
  const response = answerTo(request);
  const answer = () =>
    send({ type: "control_response", response: { subtype: "success", request_id: id, response } });
  const { usageAfterMs } = script();
  if (subtype === "get_usage" && usageAfterMs !== undefined) setTimeout(answer, usageAfterMs);
  else answer();
  if (subtype === "interrupt" && script().deaf !== true) void endTurn(turn);
}

async function endTurn(stopped: Turn | undefined): Promise<void> {
  if (script().endsAStoppedTurn === "once its answer was read") await request("heard_so_far", {});
  stopped?.stop.abort();
}

function refusalOf({ subtype, mode: wanted }: Json): string | undefined {
  if (!known.has(String(subtype))) return unsupportedOf(String(subtype));
  if (subtype !== "set_permission_mode" || wanted !== "bypassPermissions") return undefined;
  return args.includes("--allow-dangerously-skip-permissions")
    ? undefined
    : "Cannot set permission mode to bypassPermissions because the session was not started for it";
}

const known = new Set([
  "initialize",
  "interrupt",
  "get_usage",
  "get_settings",
  "set_permission_mode",
  "set_model",
  "stop_task",
]);

function unsupportedOf(subtype: string): string {
  return `Unsupported control request subtype: ${subtype}`;
}

function answerTo(request: Json): Json {
  const { settings = {}, usage = planUsage, keepsQueueAtStop } = script();
  switch (request.subtype) {
    case "initialize":
      lentServers = lentServersIn(request);
      return greeting();
    case "get_settings":
      return { effective: settings, sources: [] };
    case "get_usage":
      return usage as Json;
    case "interrupt": {
      const kept = keepsQueueAtStop === true ? queue.map(({ uuid }) => uuid) : [];
      if (kept.length === 0) queue.length = 0;
      return { still_queued: kept };
    }
    case "set_permission_mode":
      mode = String(request.mode);
      return { mode };
    case "set_model":
      model = String(request.model);
      return {};
    case "stop_task":
      setTimeout(() => helperBack(String(request.task_id), "stopped"), 0);
      return {};
    default:
      return {};
  }
}

function lentServersIn({ sdkMcpServers = [] }: Json): readonly unknown[] {
  const way = script().hearsOfLentTools ?? "in its config";
  if (way === "in the greeting") return sdkMcpServers as unknown[];
  const file = flag("--mcp-config");
  if (way === "nowhere" || file === undefined) return [];
  const { mcpServers } = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Json };
  return Object.keys(mcpServers);
}

function greeting(): Json {
  const { account = onAPlan, startsIn = "default" } = script();
  return {
    commands: [],
    agents: [],
    models,
    ...(account !== null && { account }),
    pid: process.pid,
    current_permission_mode: flag("--permission-mode") === undefined ? startsIn : mode,
    session_state: "idle",
  };
}

const onAPlan = {
  email: "keeper@example.com",
  organization: "Keeper",
  subscriptionType: "Claude Max",
  apiProvider: "firstParty",
};

const everyEffort = ["low", "medium", "high", "xhigh", "max"];

const models = [
  {
    value: "default",
    resolvedModel: "claude-wide-3",
    displayName: "The usual one",
    description: "For most things",
    supportedEffortLevels: everyEffort,
    supportsAutoMode: true,
  },
  {
    value: "tall",
    resolvedModel: "claude-tall-2",
    displayName: "Tall 2",
    description: "For long things",
    supportedEffortLevels: everyEffort,
    supportsAutoMode: true,
  },
  { value: "small", resolvedModel: "claude-small-1", displayName: "Small 1" },
];

const planUsage = {
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: null,
    seven_day: { utilization: 40, resets_at: "2030-01-02T03:00:00+00:00" },
    seven_day_opus: null,
    model_scoped: [
      { display_name: "Tall", utilization: 25, resets_at: "2030-01-02T03:00:00+00:00" },
    ],
  },
  behaviors: { day: { note: "mostly in C:\\Users\\keeper\\secret-project" } },
};

function said(line: Json): void {
  const { content } = line.message as Json;
  queue.push({ uuid: line.uuid, content });
  if (turn === undefined) void takeTurn();
  else turn.onSteer?.();
}

async function takeTurn(): Promise<void> {
  const next = queue.shift();
  if (next === undefined) return;
  remember();
  appendFileSync(turnsPath, "x");
  const steps = script().turns[turnsTaken() - 1] ?? [{ say: "ok" }];
  turn = { stop: new AbortController(), lastWords: "" };
  await meetLentServers();
  if (next === byItself && script().saysItWentOn === "once spoken to") await spokenTo(turn);
  tell({
    type: "system",
    subtype: "init",
    cwd: process.cwd(),
    tools: ["Task", "Bash", ...lentTools.map((name) => `mcp__keywork__${name}`)],
    mcp_servers: lentTools.length === 0 ? [] : [{ name: "keywork", status: "connected" }],
    model,
    permissionMode: mode,
    apiKeySource: script().paysWithKey ?? "none",
  });
  if (next !== byItself && script().beginsATurn !== "without a replay") replay(next);
  await perform(steps, turn);
  turn = undefined;
  if (queue.length === 0 && script().goesOnByItselfAfter === turnsTaken()) {
    tell({
      type: "system",
      subtype: "task_notification",
      task_id: "left-running",
      status: "completed",
      summary: 'Background command "bun test" completed (exit code 0)',
    });
    queue.push(byItself);
  }
  void takeTurn();
}

const byItself: Queued = { uuid: undefined, content: [] };

function turnsTaken(): number {
  return readFileSync(turnsPath, "utf8").length;
}

function replay({ uuid, content }: Queued): void {
  if (!args.includes("--replay-user-messages")) return;
  tell({ type: "user", message: { role: "user", content }, uuid, isReplay: true });
}

async function meetLentServers(): Promise<void> {
  if (lentServers.length === 0 || lentTools.length > 0) return;
  await serve("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} });
  await serve("notifications/initialized");
  const { tools } = (await serve("tools/list", {})) as { tools: { name: string }[] };
  lentTools = tools.map(({ name }) => name);
}

async function serve(method: string, params?: Json): Promise<Json> {
  const isNote = method.startsWith("notifications/");
  const { response } = await request("mcp_message", {
    server_name: "keywork",
    message: { jsonrpc: "2.0", ...(!isNote && { id: nextRequest }), method, params },
  });
  return ((response as Json).mcp_response as Json).result as Json;
}

async function perform(steps: readonly ClaudeStep[], ours: Turn): Promise<void> {
  const stopped = new Promise<"stopped">((done) =>
    ours.stop.signal.addEventListener("abort", () => done("stopped"), { once: true }),
  );
  for (const step of steps) {
    if ("fail" in step) {
      failed(step);
      return;
    }
    if ((await Promise.race([play(step), stopped])) === "stopped" || ours.stop.signal.aborted) {
      cutShort();
      return;
    }
  }
  closeMessage();
  tell({
    type: "result",
    subtype: "success",
    is_error: false,
    result: ours.lastWords,
    terminal_reason: "completed",
    queued_turn_count: queue.length,
  });
}

function cutShort(): void {
  for (const id of waiting.keys()) send({ type: "control_cancel_request", request_id: id });
  waiting.clear();
  closeMessage();
  const words = [{ type: "text", text: "[Request interrupted by user]" }];
  tell({ type: "user", message: { role: "user", content: words } });
  tell({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    terminal_reason: "aborted_streaming",
    errors: ["[ede_diagnostic] cut short"],
  });
}

function failed({ fail, marked }: { fail: string; marked?: string }): void {
  closeMessage();
  const content = [{ type: "text", text: fail }];
  const message = { id: newId("msg"), role: "assistant", model: "<synthetic>", content };
  tell({ type: "assistant", message, ...(marked !== undefined && { error: marked }) });
  tell({ type: "result", subtype: "success", is_error: true, result: fail });
}

async function play(step: ClaudeStep): Promise<unknown> {
  if ("say" in step) return speak(step.say, step.unstreamed === true);
  if ("think" in step) return think(step.think);
  if ("tool" in step) return useTools([step]);
  if ("together" in step) return useTools(step.together);
  if ("usage" in step) return closeMessage(step.usage);
  if ("lent" in step) return useLent(step.lent, step.args);
  if ("questions" in step) return askQuestions(step.questions);
  if ("plan" in step) return showPlan(step.plan);
  if ("helper" in step) return sendHelper(step.helper);
  if ("helperReturns" in step) return helperReturned(step.helperReturns);
  if ("elicit" in step) {
    return request("elicitation", {
      mcp_server_name: "calendar",
      message: step.elicit,
      mode: "form",
      requested_schema: { type: "object", properties: step.fields ?? {} },
    });
  }
  if ("request" in step) return request(step.request, {});
  if ("limits" in step) return tell({ type: "rate_limit_event", rate_limit_info: step.limits });
  if ("grandchild" in step) return startGrandchild();
  if ("exit" in step) return leave(step.exit, step.stderr);
  if ("until" in step) return step.until === "steered" ? steered() : new Promise(() => undefined);
  return undefined;
}

function speak(text: string, unstreamed: boolean): void {
  if (turn !== undefined) turn.lastWords = text;
  if (unstreamed) {
    closeMessage();
    const content = [{ type: "text", text }];
    tell({ type: "assistant", message: { id: newId("msg"), role: "assistant", content } });
    return;
  }
  const middle = Math.ceil(text.length / 2);
  streamBlock(
    { type: "text", text: "" },
    [text.slice(0, middle), text.slice(middle)].map((part) => ({
      type: "text_delta",
      text: part,
    })),
    { type: "text", text },
  );
}

function think(thinking: string): void {
  streamBlock(
    { type: "thinking", thinking: "", signature: "" },
    [{ type: "thinking_delta", thinking }],
    { type: "thinking", thinking, signature: "signed" },
  );
}

function streamBlock(opening: Json, deltas: readonly Json[], whole: Json): void {
  const message = openMessage(null);
  const index = message.blocks++;
  stream({ type: "content_block_start", index, content_block: opening }, message);
  for (const delta of deltas) stream({ type: "content_block_delta", index, delta }, message);
  tell({
    type: "assistant",
    message: { id: message.id, role: "assistant", content: [whole], usage: counted([2, 0, 1]) },
    parent_tool_use_id: message.parent,
  });
  stream({ type: "content_block_stop", index }, message);
}

function openMessage(parent: string | null): OpenMessage {
  if (open === undefined) {
    open = { id: newId("msg"), blocks: 0, parent };
    const message = { id: open.id, role: "assistant", content: [], usage: counted([2, 0, 1]) };
    stream({ type: "message_start", message }, open);
  }
  return open;
}

function closeMessage(usage: ClaudeCount = [10, 0, 1]): void {
  if (open === undefined) return;
  stream({ type: "message_delta", delta: {}, usage: counted(usage) }, open);
  stream({ type: "message_stop" }, open);
  open = undefined;
}

function counted([input, cached, output]: ClaudeCount): Json {
  return {
    input_tokens: input,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: output,
  };
}

async function useTools(tools: readonly ClaudeTool[]): Promise<void> {
  const uses = tools.map((step) => ({ step, id: newId("toolu") }));
  for (const { step, id } of uses) toolBlock(id, step.tool, step.input);
  const answers = uses.map(({ step, id }) => askedFor(id, step));
  closeMessage(tools[0]?.usage);
  for (const [index, { step, id }] of uses.entries()) {
    toolResult(id, step, await answers[index]);
  }
}

function toolBlock(id: string, name: string, input: unknown): void {
  streamBlock(
    { type: "tool_use", id, name, input: {} },
    [{ type: "input_json_delta", partial_json: JSON.stringify(input) }],
    { type: "tool_use", id, name, input },
  );
}

async function askedFor(id: string, step: ClaudeTool, agent?: string): Promise<Json> {
  if (step.asks === false || mode === "bypassPermissions") return { behavior: "allow" };
  return permission(id, step.tool, step.asks?.input ?? step.input, step.asks ?? {}, agent);
}

async function permission(
  id: string,
  tool: string,
  input: unknown,
  ask: ClaudeAsk,
  agent?: string,
): Promise<Json> {
  const asking = request("can_use_tool", {
    tool_name: tool,
    display_name: tool,
    tool_use_id: id,
    input,
    ...(agent !== undefined && { agent_id: agent }),
    ...(ask.suggestions !== undefined && { permission_suggestions: ask.suggestions }),
    ...(ask.reason !== undefined && { decision_reason: ask.reason }),
  });
  if (ask.withdrawn === true) {
    send({ type: "control_cancel_request", request_id: `${nextRequest - 1}` });
    return { behavior: "allow" };
  }
  const answer = (await asking).response as Json;
  for (const update of (answer.updatedPermissions as Json[] | undefined) ?? []) {
    if (update.type === "setMode") mode = String(update.mode);
  }
  if (answer.interrupt === true) turn?.stop.abort();
  return answer;
}

function toolResult(id: string, step: ClaudeTool, answer: Json | undefined): void {
  if (answer?.behavior !== "allow") {
    resultBlock(id, String(answer?.message), { refused: true });
    return;
  }
  if (step.leftOpen === true) return;
  if (step.tool === "Write") {
    writeFileSync(resolve(process.cwd(), String(step.input.file_path)), String(step.input.content));
  }
  resultBlock(id, step.fails ?? step.output ?? "done", {
    failed: step.fails !== undefined,
    about: step.about,
  });
}

interface ResultMade {
  readonly refused?: boolean;
  readonly failed?: boolean;
  readonly about?: Json | undefined;
  readonly parent?: string;
}

function resultBlock(id: string, content: string, made: ResultMade = {}): void {
  const { refused = false, failed: broken = false, about = {}, parent = null } = made;
  const is_error = refused || broken;
  tell({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content, ...(is_error && { is_error }) }],
    },
    parent_tool_use_id: parent,
    tool_use_result: about,
    tool_result_meta: [{ id, ...(refused && { non_execution_kind: "permission-rule" }) }],
  });
}

async function useLent(name: string, given: Json): Promise<void> {
  const id = newId("toolu");
  const tool = `mcp__keywork__${name}`;
  toolBlock(id, tool, given);
  const answer = permission(id, tool, given, {});
  closeMessage();
  if ((await answer).behavior !== "allow") {
    resultBlock(id, "refused", { refused: true });
    return;
  }
  const { content, isError } = await serve("tools/call", {
    name,
    arguments: given,
    _meta: { "claudecode/toolUseId": id },
  });
  resultBlock(id, String((content as Json[])[0]?.text), { failed: isError === true });
}

async function askQuestions(questions: readonly unknown[]): Promise<void> {
  const id = newId("toolu");
  toolBlock(id, "AskUserQuestion", { questions });
  const answer = permission(id, "AskUserQuestion", { questions }, {});
  closeMessage();
  const { behavior, updatedInput, message } = await answer;
  if (behavior === "allow") {
    resultBlock(id, `answered: ${JSON.stringify((updatedInput as Json).answers)}`);
  } else resultBlock(id, String(message), { refused: true });
}

async function showPlan(plan: string): Promise<void> {
  const id = newId("toolu");
  toolBlock(id, "ExitPlanMode", {});
  const answer = permission(id, "ExitPlanMode", { plan }, {});
  closeMessage();
  const { behavior, message } = await answer;
  if (behavior === "allow") {
    mode = "default";
    tell({ type: "system", subtype: "status", status: null, permissionMode: mode });
    resultBlock(id, "the plan was agreed to");
  } else resultBlock(id, String(message), { refused: true });
}

let lastHelper = "";

async function sendHelper({ about, does, usage, background }: ClaudeHelper): Promise<void> {
  const id = newId("toolu");
  lastHelper = id;
  toolBlock(id, "Task", { description: about, prompt: about, subagent_type: "general-purpose" });
  closeMessage();
  if (background === true) {
    resultBlock(id, "launched", { about: { status: "async_launched", agentId: `agent-${id}` } });
    if (does !== undefined) void workAlone(id, does);
    return;
  }
  const inner = newId("toolu");
  const content =
    does === undefined
      ? [{ type: "text", text: "looked" }]
      : [{ type: "tool_use", id: inner, name: does.tool, input: does.input }];
  tell({
    type: "assistant",
    message: { id: newId("msg"), content, usage: counted(usage ?? [5, 0, 1]) },
    parent_tool_use_id: id,
  });
  if (does !== undefined) {
    const { behavior } = await askedFor(inner, does);
    resultBlock(inner, "done", { refused: behavior !== "allow", parent: id });
  }
  resultBlock(id, "it came back");
}

/** The helper takes its step, and asks for it, once the reply that sent it is over. */
async function workAlone(id: string, does: ClaudeTool): Promise<void> {
  while (turn !== undefined) await new Promise((done) => setTimeout(done, 5));
  const inner = newId("toolu");
  tell({
    type: "assistant",
    message: {
      id: newId("msg"),
      content: [{ type: "tool_use", id: inner, name: does.tool, input: does.input }],
      usage: counted([5, 0, 1]),
    },
    parent_tool_use_id: id,
  });
  const { behavior } = await askedFor(inner, does, `agent-${id}`);
  resultBlock(inner, "done", { refused: behavior !== "allow", parent: id });
  helperBack(`agent-${id}`, behavior === "allow" ? "completed" : "failed");
}

function helperBack(task: string, status: string): void {
  tell({ type: "system", subtype: "task_notification", task_id: task, status, summary: "kettle" });
  tell({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  queue.push(byItself);
  if (turn === undefined) void takeTurn();
}

function helperReturned(status: string): void {
  tell({
    type: "system",
    subtype: "task_notification",
    task_id: `agent-${lastHelper}`,
    tool_use_id: lastHelper,
    status,
  });
}

function startGrandchild(): void {
  const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  appendFileSync(pidsPath, `${child.pid}\n`);
}

function leave(code: number, stderr: string | undefined): Promise<never> {
  if (stderr !== undefined) process.stderr.write(stderr);
  setTimeout(() => process.exit(code), 20);
  return new Promise(() => undefined);
}

async function steered(): Promise<void> {
  const ours = turn;
  if (ours === undefined) return;
  await spokenTo(ours);
  const way = script().takesUpSteering;
  if (way === "in a turn of its own") return;
  for (const taken of queue.splice(0)) if (way !== "without a replay") replay(taken);
}

function spokenTo(ours: Turn): Promise<void> {
  if (queue.length > 0) return Promise.resolve();
  return new Promise((heard) => {
    ours.onSteer = heard;
  });
}

function request(subtype: string, params: Json): Promise<Json> {
  const id = `${nextRequest++}`;
  return new Promise((answered) => {
    waiting.set(id, answered);
    send({ type: "control_request", request_id: id, request: { subtype, ...params } });
  });
}

function stream(event: Json, message: OpenMessage): void {
  tell({ type: "stream_event", event, parent_tool_use_id: message.parent });
}

function tell(line: Json): void {
  send({ session_id: session, parent_tool_use_id: null, ...line });
}

function send(line: Json): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

function newId(kind: string): string {
  blockCount += 1;
  return `${kind}_${process.pid}_${blockCount}`;
}

function sessions(): string[] {
  return existsSync(sessionsPath)
    ? (JSON.parse(readFileSync(sessionsPath, "utf8")) as string[])
    : [];
}

function remember(): void {
  if (args.includes("--no-session-persistence") || sessions().includes(session)) return;
  writeFileSync(sessionsPath, JSON.stringify([...sessions(), session]));
}
