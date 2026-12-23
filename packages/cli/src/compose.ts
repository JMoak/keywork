import { homedir } from "node:os";
import {
  type AfterSave,
  Agent,
  type AgentHooks,
  type AgentOptions,
  AskedAsideProvider,
  actionRecallBudget,
  askGateElicitation,
  askGateUnconfined,
  type BootstrapInjection,
  type BotChoice,
  type BotDefinition,
  buildSystemPrompt,
  builtinDecider,
  Checkpoints,
  ChildSlots,
  type ContextInjection,
  childGuardOf,
  childTagOf,
  claimSession,
  composeAfterSave,
  contextBudgetFor,
  coreTools,
  creatureTagOf,
  creatureTools,
  type DelegationSeams,
  type DiagnosticsLog,
  type DiagnosticsPublication,
  declaredContextWindow,
  delegateTool,
  delegateToolName,
  diagnosticsObserver,
  type EngineEvents,
  EventBus,
  ExtensionHost,
  type ExtensionLoadReport,
  heardNoteSource,
  inSections,
  isOutsideProvider,
  keeperSections,
  type LanguagePort,
  type LanguageServerSetting,
  languagePort,
  languageServersFor,
  loadExtensions,
  loadProjectInstructions,
  McpOAuth,
  McpRegistry,
  MemoryFlush,
  type MemoryRecall,
  type Message,
  type MessageTarget,
  memoryRecallTools,
  messageText,
  narrowedPermissions,
  type PermissionResolver,
  type PersistentShell,
  type PictureSource,
  type PicturesKept,
  type ProgramOrigin,
  type Provider,
  pointOfActionRecall,
  RepoMap,
  repoMapTokenBudget,
  restrictTools,
  type Sandbox,
  type SandboxMode,
  type ScheduleTarget,
  type SessionStartReason,
  type SessionStore,
  type ShowTarget,
  SkillLibrary,
  SkillTelemetry,
  type SpillSource,
  type SpillStore,
  sandboxFor,
  showToolName,
  skillConventionDirs,
  skillLibraryTools,
  speakingAs,
  type Tool,
  type ToolGuard,
  type ToolScope,
  toolScope,
  type WorkshopSeat,
  type WorkspaceSandbox,
  withReadRoots,
  workspaceSandbox,
  yardPrompt,
  yardToolNames,
  yardTools,
} from "@keywork/engine";

export type WorkshopTurns = Omit<WorkshopSeat, "tools">;

import type { McpServerConfig, ModelCapabilitiesConfig, PromptsConfig } from "@keywork/shared";
import {
  mostSpecificMatch,
  openWorkspace,
  platformVault,
  resolveAnchor,
  revealServerSecrets,
  toError,
} from "@keywork/shared";
import type { ArcService } from "./arcs.ts";
import { defaultAuthDir } from "./auth-store.ts";
import type { BotLearning, BotMemory } from "./bot-memory.ts";
import { loadWorkspaceExtensions, type WorkspaceExtensions } from "./commands.ts";
import {
  bootstrapInjection,
  type CitationTrail,
  type MemoryAccess,
  memoryRecall,
  resolveSessionKey,
  type SessionKey,
  withMemoryPrompt,
  workspaceMemoryAccess,
} from "./memory.ts";
import type { DeciderFor, MemoryDeciderSetup } from "./memory-decider.ts";
import { skillTelemetryFile, snapshotGitDir, workspaceIdentity } from "./paths.ts";
import { type OutsideHosting, outsideNeedsHost, outsideNeedsTrust } from "./serve-outside.ts";
import { newSessionFileName } from "./sessions/store.ts";

export interface CompositionOptions {
  cwd: string;
  projectTrusted: boolean;
  workspaceSlug?: string | undefined;
  prompts?: PromptsConfig | undefined;
  mcpServers?: Record<string, McpServerConfig> | undefined;
  repoMap?: "auto" | "off" | undefined;
  models?: ModelCapabilitiesConfig | undefined;
  lsp?: LanguageServerSetting | undefined;
  sandbox?: SandboxMode | undefined;
  onFileSaved?: ((path: string) => void) | undefined;
  notice?: ((text: string) => void) | undefined;
  diagnosticsLog?: (() => Pick<DiagnosticsLog, "log"> | undefined) | undefined;
  checkpoints?: "on" | "off";
  reportCheckpointsUnavailable?: ((message: string) => void) | undefined;
  userRoot?: string | undefined;
  checkpointsGitDir?: string | undefined;
  memoryDecider?: MemoryDeciderSetup | undefined;
}

export interface Composition {
  cwd: string;
  scope: ToolScope;
  memoryDecider: DeciderFor;
  systemPromptFor(modelId: string | undefined): string;
  systemPromptWith(modelId: string | undefined, memoryInjection: string): string;
  promptInjectionsWith(modelId: string | undefined, memoryInjection: string): string[];
  keeperPromptsFor(modelId: string | undefined): string[];
  standingInjections: readonly ContextInjection[];
  memory: MemoryAccess;
  bootstrap: BootstrapInjection | undefined;
  checkpoints: Checkpoints | undefined;
  extensions: WorkspaceExtensions;
  host: ExtensionHost;
  hostReport: ExtensionLoadReport;
  skills: SkillLibrary;
  mcp: McpRegistry | undefined;
  repoMap: RepoMap | undefined;
  languagePort: LanguagePort | undefined;
  sandbox: WorkspaceSandbox;
  afterSave: AfterSave | undefined;
  afterSaveFor(onPublished: (publication: DiagnosticsPublication) => void): AfterSave | undefined;
}

export async function composeWorkspace(options: CompositionOptions): Promise<Composition> {
  const { cwd, projectTrusted, workspaceSlug } = options;
  const instructions = projectTrusted ? await loadProjectInstructions(cwd) : undefined;
  const memory = workspaceMemoryAccess(cwd, projectTrusted, workspaceSlug);
  const bootstrap = await bootstrapInjection(memory());
  const repoMap = await openRepoMap(cwd, projectTrusted, options.repoMap);
  const systemPromptWith = (modelId: string | undefined, memoryInjection: string): string => {
    const map = repoMapPrompt(repoMap, options.models, modelId);
    return withMemoryPrompt(
      buildSystemPrompt({
        ...(instructions !== undefined && { projectInstructions: instructions }),
        ...(options.prompts !== undefined && { prompts: options.prompts }),
        ...(modelId !== undefined && { modelId }),
        ...(map !== undefined && { repoMap: map }),
      }),
      memoryInjection,
    );
  };
  const systemPromptFor = (modelId: string | undefined): string =>
    systemPromptWith(modelId, bootstrap?.text ?? "");
  const promptInjectionsWith = (modelId: string | undefined, memoryInjection: string): string[] =>
    [instructions, repoMapPrompt(repoMap, options.models, modelId), memoryInjection].filter(
      (text): text is string => text !== undefined && text.trim() !== "",
    );
  const checkpoints = options.checkpoints === "off" ? undefined : await openCheckpoints(options);
  const userRoot = options.userRoot ?? homedir();
  const extensions = await loadWorkspaceExtensions(cwd, projectTrusted, userRoot);
  const skills = await openSkillLibrary(extensions, {
    cwd,
    projectTrusted,
    workspaceSlug,
    userRoot,
  });
  const mcp = startMcpRegistry(options.mcpServers);
  const scope = workspaceToolScope(cwd, projectTrusted, workspaceSlug);
  const { host, hostReport } = await openExtensionHost(scope, { cwd, projectTrusted, userRoot });
  const sandbox = await openSandbox(scope, options);
  const port = openLanguagePort(scope, options, sandbox.configured);
  const afterSaveFor = (onPublished: (publication: DiagnosticsPublication) => void) =>
    composeAfterSave(
      [
        refreshingOnSave(repoMap, options.onFileSaved),
        port === undefined ? undefined : diagnosticsObserver(port, { cwd, onPublished }),
      ],
      {
        onFailure: (error, path) =>
          options.diagnosticsLog?.()?.log("error", "afterSave.failed", { path, error }),
      },
    );
  const decider = options.memoryDecider;
  if (decider?.sessionNotice !== undefined) options.notice?.(decider.sessionNotice);
  return {
    cwd,
    scope,
    memoryDecider: decider?.deciderFor ?? builtinDecider,
    systemPromptFor,
    systemPromptWith,
    promptInjectionsWith,
    keeperPromptsFor: (modelId) =>
      keeperSections({
        ...(options.prompts !== undefined && { prompts: options.prompts }),
        ...(modelId !== undefined && { modelId }),
      }),
    standingInjections: standingInjectionsFor(instructions, bootstrap?.text ?? "", repoMap),
    memory,
    bootstrap,
    checkpoints,
    extensions,
    host,
    hostReport,
    skills,
    mcp,
    repoMap,
    languagePort: port,
    sandbox,
    afterSave: afterSaveFor(() => undefined),
    afterSaveFor,
  };
}

export async function closeExtensionHost(host: ExtensionHost): Promise<void> {
  await host.endSession("exit");
  await host.dispose();
}

export function sessionReasonFor(store: SessionStore): SessionStartReason {
  return store.messages().length > 0 ? "resume" : "start";
}

interface ExtensionHostPlace {
  cwd: string;
  projectTrusted: boolean;
  userRoot: string;
}

async function openExtensionHost(
  scope: ToolScope,
  { cwd, projectTrusted, userRoot }: ExtensionHostPlace,
): Promise<{ host: ExtensionHost; hostReport: ExtensionLoadReport }> {
  const host = new ExtensionHost({
    bus: new EventBus<EngineEvents>(),
    reservedToolNames: [
      ...coreTools(scope).map((tool) => tool.name),
      delegateToolName,
      ...yardToolNames,
    ],
  });
  const hostReport = await loadExtensions({ userRoot, projectRoot: cwd, projectTrusted }, host);
  return { host, hostReport };
}

export function workspaceToolScope(
  cwd: string,
  projectTrusted: boolean,
  workspaceSlug?: string,
): ToolScope {
  const anchorRoot = resolveAnchor(cwd).root;
  const linkedDirs = projectTrusted ? (openWorkspace(cwd, workspaceSlug)?.contextDirs ?? []) : [];
  return toolScope(cwd, [anchorRoot, ...linkedDirs]);
}

export interface AgentCompositionOptions {
  permissions?: PermissionResolver | undefined;
  arcs?: ArcService | undefined;
  bots?: BotMemory | undefined;
  citations?: CitationTrail | undefined;
  thinking?: boolean | undefined;
  notice?: ((text: string) => void) | undefined;
  delegation?: DelegationHost | undefined;
  outside?: OutsideWorkplace | undefined;
}

export interface OutsideWorkplace {
  hosting: OutsideHosting;
  trusted: boolean;
  goOn?: ProgramGoesOn | undefined;
}

export type ProgramGoesOn = (
  sessionId: string,
  why: string,
  origin: ProgramOrigin,
  stillUnheard: () => boolean,
) => Promise<void>;

export interface DelegationHost {
  storeOf(sessionId: string): SessionStore | undefined;
  attach?(child: SessionStore, agent: Agent): void;
  release?(childId: string): void;
}

export interface CreatureSeat {
  workshop: string;
  worksOnACopy?: boolean | undefined;
  sealed?: boolean | undefined;
  identity?: string | undefined;
  injection?: (() => string | Promise<string>) | undefined;
  outside?: OutsideIntroduction | undefined;
  workshopTools?: readonly Tool[] | undefined;
  workshopTurns?: WorkshopTurns | undefined;
  schedule?: ScheduleTarget | undefined;
  message?: MessageTarget | undefined;
  readable?: readonly string[] | undefined;
}

export interface OutsideIntroduction {
  standing(): Promise<string>;
  leftForIt(): string;
}

export interface AgentBuildSpec {
  provider: Provider;
  guard: ToolGuard;
  bot?: BotDefinition | undefined;
  creature?: CreatureSeat | undefined;
  show?: ShowTarget | undefined;
  history?: readonly Message[] | undefined;
  bus?: EventBus<EngineEvents> | undefined;
  sessionId?: SessionKey | undefined;
  onRetrieval?: ((disclosure: string) => void) | undefined;
  shell?: PersistentShell | undefined;
  spills?: SpillStore | SpillSource | undefined;
  pictures?: PictureSource | PicturesKept | undefined;
  permissions?: PermissionResolver | undefined;
  child?: ChildPlacement | undefined;
}

export interface ChildPlacement {
  toolCeiling: readonly string[] | undefined;
}

export interface AgentComposition {
  build(spec: AgentBuildSpec): Agent;
  flushFor(sessionId: string, provider: Provider): MemoryFlush | undefined;
  flushOf(sessionId: string): MemoryFlush | undefined;
  providerOf(sessionId: string): Provider | undefined;
  release(sessionId: string): void;
}

export function composeAgents(
  composition: Composition,
  options: AgentCompositionOptions = {},
): AgentComposition {
  const flushes = new Map<string, MemoryFlush>();
  const providers = new Map<string, Provider>();
  const flushFor = (sessionId: string, provider: Provider): MemoryFlush | undefined => {
    const memory = composition.memory();
    if (memory === undefined) return undefined;
    providers.set(sessionId, provider);
    const existing = flushes.get(sessionId);
    if (existing !== undefined) return existing;
    const workspaceStore = memory.store;
    const flush = new MemoryFlush({
      provider: followingProvider(() => providers.get(sessionId) ?? provider),
      store: workspaceStore,
      dailyStore: () => options.arcs?.layerStoreFor(sessionId) ?? workspaceStore,
      bot: () => options.bots?.flushTarget(sessionId),
      systemPrompt: composition.systemPromptFor(undefined),
      session: sessionId,
    });
    flushes.set(sessionId, flush);
    return flush;
  };
  const shared: SharedAgentState = {
    replyTapped: new WeakSet<EventBus<EngineEvents>>(),
    slots: new ChildSlots(),
    flushFor,
  };
  return {
    build: (spec) => buildAgent(composition, options, spec, shared),
    flushFor,
    flushOf: (sessionId) => flushes.get(sessionId),
    providerOf: (sessionId) => providers.get(sessionId),
    release: (sessionId) => {
      flushes.delete(sessionId);
      providers.delete(sessionId);
    },
  };
}

export function startMcpRegistry(
  servers: Record<string, McpServerConfig> | undefined,
): McpRegistry | undefined {
  if (servers === undefined || Object.keys(servers).length === 0) return undefined;
  const vault = platformVault({ dataDir: defaultAuthDir() });
  const registry = new McpRegistry({
    servers,
    reveal: (config) => revealServerSecrets(config, vault),
    auth: new McpOAuth({ vault }),
  });
  registry.start();
  return registry;
}

function openCheckpoints(options: CompositionOptions): Promise<Checkpoints | undefined> {
  return Checkpoints.open({
    worktree: options.cwd,
    gitDir: options.checkpointsGitDir ?? snapshotGitDir(options.cwd, options.workspaceSlug),
    notice: options.notice,
  }).catch((cause: unknown) => {
    options.reportCheckpointsUnavailable?.(toError(cause).message);
    return undefined;
  });
}

function standingInjectionsFor(
  projectInstructions: string | undefined,
  bootstrap: string,
  repoMap: RepoMap | undefined,
): ContextInjection[] {
  const mappedFiles = repoMap?.facts().files ?? 0;
  const mappedLabel = mappedFiles === 1 ? "1 file" : `${mappedFiles} files`;
  return [
    ...(projectInstructions === undefined
      ? []
      : [{ source: "project-instructions" as const, id: "AGENTS.md" }]),
    ...(bootstrap === "" ? [] : [{ source: "memory-bootstrap" as const, scope: "workspace" }]),
    ...(mappedFiles === 0
      ? []
      : [{ source: "repo-map" as const, id: mappedLabel, scope: "workspace" }]),
  ];
}

async function openRepoMap(
  cwd: string,
  projectTrusted: boolean,
  setting: "auto" | "off" | undefined,
): Promise<RepoMap | undefined> {
  if (!projectTrusted || setting === "off") return undefined;
  const map = new RepoMap({ root: cwd });
  await map.build();
  return map;
}

function repoMapPrompt(
  map: RepoMap | undefined,
  models: ModelCapabilitiesConfig | undefined,
  modelId: string | undefined,
): string | undefined {
  if (map === undefined) return undefined;
  const window = mostSpecificMatch(models, modelId)?.contextWindow;
  const rendered = map.serialize(repoMapTokenBudget(window));
  return rendered === "" ? undefined : rendered;
}

function refreshingOnSave(
  map: RepoMap | undefined,
  onFileSaved: ((path: string) => void) | undefined,
): AfterSave | undefined {
  if (map === undefined && onFileSaved === undefined) return undefined;
  return async (path) => {
    map?.markStale();
    void map?.refreshIfStale();
    onFileSaved?.(path);
    return undefined;
  };
}

async function openSandbox(
  scope: ToolScope,
  options: CompositionOptions,
): Promise<WorkspaceSandbox> {
  const configured = await sandboxFor(options.sandbox ?? "off", scope);
  if (configured.refusal !== undefined) options.notice?.(configured.refusal.message);
  return workspaceSandbox(configured);
}

function openLanguagePort(
  scope: ToolScope,
  options: CompositionOptions,
  sandbox: Sandbox,
): LanguagePort | undefined {
  const servers = languageServersFor(options.lsp);
  if (!options.projectTrusted || Object.keys(servers).length === 0) return undefined;
  return languagePort(scope, {
    servers,
    sandbox,
    diagnostics: {
      log: (level, event, payload) => options.diagnosticsLog?.()?.log(level, event, payload),
    },
    onMissing: (language) =>
      options.notice?.(
        `no ${language} language server on PATH · diagnostics off for ${servers[language]?.extensions.join(" ") ?? language}`,
      ),
  });
}

function followingProvider(current: () => Provider): Provider {
  return {
    get name() {
      return current().name;
    },
    get modelId() {
      return current().modelId;
    },
    get capabilities() {
      return current().capabilities;
    },
    stream: (request) => current().stream(request),
  };
}

interface SharedAgentState {
  replyTapped: WeakSet<EventBus<EngineEvents>>;
  slots: ChildSlots;
  flushFor: AgentComposition["flushFor"];
}

function buildAgent(
  composition: Composition,
  options: AgentCompositionOptions,
  spec: AgentBuildSpec,
  shared: SharedAgentState,
): Agent {
  let self: Agent | undefined;
  const recall = journalingRecall(
    memoryRecall(
      composition.memory(),
      spec.sessionId,
      spec.onRetrieval,
      options.arcs,
      options.bots,
    ),
    () => self,
  );
  const tap = options.citations?.tapFor(spec.sessionId);
  const skills =
    (spec.bot === undefined ? undefined : options.bots?.skillsFor(spec.bot)) ?? composition.skills;
  const bot = spec.bot;
  const basePermissions = spec.permissions ?? options.permissions;
  const permissions =
    bot === undefined ? basePermissions : narrowedPermissions(bot, basePermissions);
  const delegation = delegationFor(composition, options, spec, shared, {
    permissions,
    agent: () => self,
  });
  const seat = spec.creature;
  const baseTools = [
    ...(seat?.workshopTools !== undefined
      ? [...seat.workshopTools, ...creatureTools(seat)]
      : coreTools(withReadRoots(composition.scope, seat?.readable ?? []), {
          schedule: seat?.schedule,
          message: seat?.message,
          shell: spec.shell,
          vault: composition.memory()?.store,
          worktree: composition.checkpoints,
          origin: () => self?.turnOrigin(),
          session: () => resolveSessionKey(spec.sessionId),
          onToolOutput: (chunk) => self?.reportToolOutput(chunk),
          onToolExit: (exitCode) => self?.reportToolExit(exitCode),
          afterSave: composition.afterSaveFor((publication) =>
            self?.bus.emit("diagnostics.published", publication),
          ),
          sandbox: composition.sandbox.forAgent(
            askGateUnconfined(spec.guard, {
              say: options.notice,
              onDecision: (decision) => self?.bus.emit("gate.permission", { decision }),
            }),
          ),
        })),
    ...(recall === undefined
      ? []
      : memoryRecallTools(recall.store, recall.search, recall.onRecall, tap)),
    ...(spec.show === undefined ? [] : yardTools(spec.show, (fact) => self?.reportToolFact(fact))),
    ...skillToolsFor(skills, () => self),
    ...(delegation === undefined ? [] : [delegateTool(delegation)]),
  ];
  const tools =
    composition.mcp === undefined
      ? () => baseTools
      : composition.mcp.surface(baseTools, {
          elicit: askGateElicitation(spec.guard, {
            say: (line) => options.notice?.(line),
            onAsk: (ask) => self?.bus.emit("gate.ask", { ask }),
            onDecision: (decision) => self?.bus.emit("gate.permission", { decision }),
          }),
        });
  const narrowing = toolNarrowing(bot, spec.child?.toolCeiling);
  const offered = narrowing === undefined ? baseTools : narrowing(baseTools);
  const yardSeat = offered.some((tool) => tool.name === showToolName) ? spec.show : undefined;
  const learning = bot === undefined ? undefined : options.bots?.bootstrapFor(bot);
  const prompt = promptFor(composition, spec.provider.modelId, bot, learning);
  const session = () => resolveSessionKey(spec.sessionId);
  const outside = outsideWork(composition, options, spec, {
    offered,
    prompt,
    permissions,
    yardSeat,
    agent: () => self,
    flushFor: shared.flushFor,
  });
  const hooks = withCreatureInjection(composition.host.agentHooks({ session }), spec.creature);
  const agent = new Agent({
    provider: spec.provider,
    tools: narrowing === undefined ? tools : () => narrowing(tools()),
    hooks: narrowing === undefined ? hooks : hooksNarrowedBy(hooks, narrowing),
    systemPrompt:
      yardSeat === undefined ? prompt.systemPrompt : `${prompt.systemPrompt}\n\n${yardPrompt}`,
    promptInjections: prompt.promptInjections,
    standingInjections: prompt.standingInjections,
    guard: spec.guard,
    ...(options.thinking === true && { thinking: true }),
    ...(permissions !== undefined && { permissions }),
    ...outside,
    ...(spec.history !== undefined && { history: spec.history }),
    ...(spec.bus !== undefined && { bus: spec.bus }),
    ...(spec.spills !== undefined && { spills: spec.spills }),
    ...(spec.pictures !== undefined && { pictures: spec.pictures }),
    ...(yardSeat !== undefined &&
      spec.child === undefined && {
        notes: heardNoteSource(yardSeat),
      }),
    ...(recall !== undefined && {
      actionRecall: pointOfActionRecall({
        search: recall.search,
        tokens: actionRecallBudget(contextBudgetFor(declaredContextWindow(spec.provider))),
        ...(tap !== undefined && { tap }),
        decider: composition.memoryDecider(),
        onDecision: (decision) => self?.bus.emit("memory.decided", { decision }),
        onRecall: (noteName) =>
          self?.bus.emit("context.injected", {
            injection: { source: "memory-action", id: noteName, scope: "workspace" },
          }),
      }),
    }),
  });
  self = agent;
  composition.host.observe(agent.bus, { session });
  wireReplyCitations(agent, options.citations, spec.sessionId, shared.replyTapped);
  wireBootstrapCitations(agent, options.citations, spec.sessionId, prompt.bootstrap);
  return agent;
}

interface OutsideParts {
  offered: readonly Tool[];
  prompt: ComposedPrompt;
  permissions: PermissionResolver | undefined;
  yardSeat: ShowTarget | undefined;
  agent: () => Agent | undefined;
  flushFor: AgentComposition["flushFor"];
}

type OutsideWork = Pick<
  AgentOptions,
  "turns" | "tools" | "systemPrompt" | "promptInjections" | "standingInjections" | "permissions"
>;

function outsideWork(
  composition: Composition,
  options: AgentCompositionOptions,
  spec: AgentBuildSpec,
  { offered, prompt, permissions, yardSeat, agent, flushFor }: OutsideParts,
): OutsideWork | undefined {
  const { provider, bot, creature: seat } = spec;
  if (options.outside === undefined || !isOutsideProvider(provider)) return undefined;
  const { hosting, trusted, goOn } = options.outside;
  const { memory } = prompt;
  const tools = offered.filter(({ name }) => !doneByTheProgram.has(name));
  const heard = yardSeat === undefined ? undefined : heardNoteSource(yardSeat);
  const standing = inSections([
    seat?.identity,
    bot?.prompt,
    ...composition.keeperPromptsFor(provider.modelId),
    memory,
    yardSeat === undefined ? undefined : yardPrompt,
  ]);
  const sessionId = () => resolveSessionKey(spec.sessionId);
  const flush = () => {
    const id = sessionId();
    if (id === undefined) return undefined;
    return flushFor(id, new AskedAsideProvider(provider, (text) => hosting.askAside(id, text)));
  };
  flush();
  return {
    tools,
    systemPrompt: standing,
    promptInjections: memory === "" ? [] : [memory],
    standingInjections: prompt.standingInjections.filter(
      ({ source }) => source === "memory-bootstrap",
    ),
    ...(bot?.tools !== undefined && { permissions: onlyThese(bot.tools, permissions) }),
    turns: hosting.turnsFor({
      provider,
      place: { scope: withReadRoots(composition.scope, seat?.readable ?? []) },
      tools,
      refused: whyNotOutside(seat, trusted),
      sessionId,
      store: () => {
        const id = sessionId();
        return id === undefined ? undefined : options.delegation?.storeOf(id);
      },
      agent,
      instructions: async () =>
        inSections([standing, await (seat?.outside?.standing() ?? seat?.injection?.())]),
      notes: () => inSections([seat?.outside?.leftForIt(), heard?.()]),
      learn: async () => {
        await flush()?.flushNow(agent()?.history() ?? []);
      },
      ...(goOn !== undefined && {
        goOn: async (why, origin, stillUnheard) => {
          const id = sessionId();
          if (id !== undefined) await goOn(id, why, origin, stillUnheard);
        },
      }),
    }),
  };
}

const doneByTheProgram = new Set(["read", "write", "edit", "bash", delegateToolName]);

function onlyThese(
  tools: readonly string[],
  permissions: PermissionResolver | undefined,
): PermissionResolver {
  const allowed = new Set([...tools, "question"]);
  return (call) => (allowed.has(call.name) ? permissions?.(call) : "deny");
}

function whyNotOutside(seat: CreatureSeat | undefined, trusted: boolean): string | undefined {
  if (seat?.sealed === true) return outsideNeedsHost;
  return trusted ? undefined : outsideNeedsTrust;
}

interface ParentAgent {
  permissions: PermissionResolver | undefined;
  agent: () => Agent | undefined;
}

function delegationFor(
  composition: Composition,
  options: AgentCompositionOptions,
  spec: AgentBuildSpec,
  shared: SharedAgentState,
  parent: ParentAgent,
): DelegationSeams | undefined {
  const host = options.delegation;
  if (host === undefined || spec.child !== undefined) return undefined;
  const parentBot = spec.bot;
  const parentStore = (): SessionStore | undefined => {
    const id = resolveSessionKey(spec.sessionId);
    return id === undefined ? undefined : host.storeOf(id);
  };
  return {
    host: {
      forge: ({ bot, bus, store }) =>
        buildAgent(
          composition,
          options,
          {
            provider: spec.provider,
            guard: childGuardOf(spec.guard),
            bot: composition.extensions.bots.find((candidate) => candidate.name === bot),
            creature: childSeatOf(spec.creature, bot === parentBot?.name),
            show: spec.show,
            bus,
            sessionId: store?.header.id,
            spills: store?.spills(),
            pictures: store?.pictures(),
            permissions: parent.permissions,
            child: { toolCeiling: parentBot?.tools },
          },
          shared,
        ),
      attach: (child, agent) => {
        claimForParent(parentStore(), child, options.notice);
        host.attach?.(child, agent);
      },
      release: (childId) => host.release?.(childId),
    },
    slots: shared.slots,
    bots: composition.extensions.bots.map(botChoiceOf),
    parentBot: parentBot?.name,
    refusalEndsRun: spec.guard.declineEndsRun === true,
    parentStore,
    parentCall: () => parent.agent()?.runningCall(),
    parentBus: () => parent.agent()?.bus,
    reportActivity: (line) => parent.agent()?.reportToolOutput(`${line}\n`),
    newSessionFileName,
  };
}

function childSeatOf(seat: CreatureSeat | undefined, sameBot: boolean): CreatureSeat | undefined {
  if (seat === undefined || sameBot) return seat;
  return { workshop: seat.workshop, workshopTools: seat.workshopTools };
}

function claimForParent(
  parent: SessionStore | undefined,
  child: SessionStore,
  notice: ((text: string) => void) | undefined,
): void {
  const tag = parent === undefined ? undefined : creatureTagOf(parent.entries());
  if (tag === undefined || child.botBinding() !== tag.creature) return;
  claimSession(child, childTagOf(tag)).catch((cause: unknown) =>
    notice?.(
      `child ${child.header.id.slice(0, 8)} was not tagged for ${tag.creature}: ${toError(cause).message}`,
    ),
  );
}

function withCreatureInjection(hooks: AgentHooks, seat: CreatureSeat | undefined): AgentHooks {
  const injection = seat?.injection;
  if (injection === undefined) return hooks;
  const identity = seat?.identity;
  return {
    ...hooks,
    systemPrompt: async (base) => {
      const prompt = (await hooks.systemPrompt?.(base)) ?? base;
      const own = identity === undefined ? prompt : speakingAs(identity, prompt);
      return `${own}\n\n${await injection()}`;
    },
  };
}

function botChoiceOf(bot: BotDefinition): BotChoice {
  return { name: bot.name, ...(bot.description !== undefined && { description: bot.description }) };
}

type ToolNarrowing = (tools: readonly Tool[]) => Tool[];

function toolNarrowing(
  bot: BotDefinition | undefined,
  ceiling: readonly string[] | undefined,
): ToolNarrowing | undefined {
  if (bot === undefined && ceiling === undefined) return undefined;
  return (tools) =>
    withinCeiling(bot === undefined ? [...tools] : restrictTools(tools, bot), ceiling);
}

function withinCeiling(tools: Tool[], ceiling: readonly string[] | undefined): Tool[] {
  if (ceiling === undefined) return tools;
  const allowed = new Set(ceiling);
  return tools.filter((tool) => allowed.has(tool.name));
}

function hooksNarrowedBy(hooks: AgentHooks, narrowing: ToolNarrowing): AgentHooks {
  return { ...hooks, tools: () => narrowing(hooks.tools?.() ?? []) };
}

interface ComposedPrompt {
  systemPrompt: string;
  promptInjections: readonly string[];
  standingInjections: readonly ContextInjection[];
  memory: string;
  bootstrap?: BootstrapInjection;
}

function promptFor(
  composition: Composition,
  modelId: string | undefined,
  bot: BotDefinition | undefined,
  learning: BotLearning | undefined,
): ComposedPrompt {
  const composed = bot === undefined || bot.prompt === "";
  if (learning === undefined || bot === undefined) {
    return composed
      ? {
          systemPrompt: composition.systemPromptFor(modelId),
          promptInjections: composition.promptInjectionsWith(
            modelId,
            composition.bootstrap?.text ?? "",
          ),
          standingInjections: composition.standingInjections,
          memory: composition.bootstrap?.text ?? "",
        }
      : { systemPrompt: bot.prompt, promptInjections: [], standingInjections: [], memory: "" };
  }
  const botInjection: ContextInjection = { source: "memory-bootstrap", scope: `bot:${bot.name}` };
  const announced = learning.own.text === "" ? [] : [botInjection];
  return composed
    ? {
        systemPrompt: composition.systemPromptWith(modelId, learning.composed.text),
        promptInjections: composition.promptInjectionsWith(modelId, learning.composed.text),
        standingInjections: [...composition.standingInjections, ...announced],
        memory: learning.composed.text,
        bootstrap: learning.composed,
      }
    : {
        systemPrompt: withMemoryPrompt(bot.prompt, learning.own.text),
        promptInjections: [learning.own.text],
        standingInjections: announced,
        memory: learning.own.text,
        bootstrap: learning.own,
      };
}

function wireBootstrapCitations(
  agent: Agent,
  citations: CitationTrail | undefined,
  sessionKey: SessionKey | undefined,
  bootstrap: BootstrapInjection | undefined,
): void {
  if (citations === undefined || sessionKey === undefined || bootstrap === undefined) return;
  let recorded = false;
  agent.bus.on("turn.started", () => {
    if (recorded) return;
    const id = resolveSessionKey(sessionKey);
    if (id === undefined) return;
    recorded = true;
    citations.recordBootstrap(id, bootstrap);
  });
}

function wireReplyCitations(
  agent: Agent,
  citations: CitationTrail | undefined,
  sessionKey: SessionKey | undefined,
  replyTapped: WeakSet<EventBus<EngineEvents>>,
): void {
  if (citations === undefined || sessionKey === undefined) return;
  if (replyTapped.has(agent.bus)) return;
  replyTapped.add(agent.bus);
  agent.bus.on("turn.completed", ({ message, replay }) => {
    if (replay === true) return;
    const id = resolveSessionKey(sessionKey);
    if (id !== undefined) citations.recordReply(id, messageText(message));
  });
}

function journalingRecall(
  recall: MemoryRecall | undefined,
  agent: () => Agent | undefined,
): MemoryRecall | undefined {
  if (recall === undefined) return undefined;
  return {
    ...recall,
    onRecall: (noteName) => {
      recall.onRecall?.(noteName);
      agent()?.bus.emit("context.injected", {
        injection: { source: "memory-recall", id: noteName, scope: "workspace" },
      });
    },
  };
}

function skillToolsFor(skills: SkillLibrary, agent: () => Agent | undefined): Tool[] {
  if (skills.skills().length === 0 && !skills.canCreate()) return [];
  return skillLibraryTools(skills, {
    onUse: (skill) =>
      agent()?.bus.emit("context.injected", { injection: { source: "skill", id: skill.name } }),
  });
}

interface SkillLibraryPlace {
  cwd: string;
  projectTrusted: boolean;
  workspaceSlug: string | undefined;
  userRoot: string;
}

async function openSkillLibrary(
  extensions: WorkspaceExtensions,
  { cwd, projectTrusted, workspaceSlug, userRoot }: SkillLibraryPlace,
): Promise<SkillLibrary> {
  const telemetry = await SkillTelemetry.open({
    file: skillTelemetryFile(workspaceIdentity(cwd, workspaceSlug), userRoot),
  });
  return new SkillLibrary({
    skills: extensions.skills,
    telemetry,
    ...(projectTrusted && {
      genesis: { root: cwd, source: "project", convention: skillConventionDirs[0] ?? "" },
    }),
  });
}
