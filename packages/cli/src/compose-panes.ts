import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Checkpoints,
  coreTools,
  type Provider,
  type RuntimeOwnership,
  renderCommand,
  type SessionStore,
  scanTemplate,
  suggestTitle,
  tapJournal,
} from "@keywork/engine";
import {
  type KeyworkConfig,
  paletteOverridesOf,
  startupThemeName,
  type TrustStore,
} from "@keywork/shared";
import {
  type AfterTurn,
  type AgentFactory,
  type AppOptions,
  type Compactor,
  checkpointBaseline,
  crashLogFile,
  type DiffPort,
  detectCapabilities,
  detectTerminalColors,
  type ExtensionsPort,
  type GitRunner,
  gitHeadBaseline,
  guardedShellEscape,
  type NoticeSource,
  noBaselineNotice,
  readinessNotice,
  runApp,
  stdioColorTransport,
  systemTheme,
  type TerminalColors,
  untrustedNotice,
  type WorkspacePort,
  type WorkspaceSetupPort,
  type WorkspacesPort,
  workingFileReader,
} from "@keywork/tui";
import { closingSeamFor, latestArcActivity } from "./arc-seams.ts";
import { arcService, arcsUnavailable } from "./arcs.ts";
import { type BotMemory, botMemory } from "./bot-memory.ts";
import { botService } from "./bots.ts";
import { commandRuntime, type WorkspaceExtensions } from "./commands.ts";
import {
  type AgentComposition,
  type Composition,
  closeExtensionHost,
  composeAgents,
  composeWorkspace,
  sessionReasonFor,
} from "./compose.ts";
import { extensionHostPort } from "./extensions-command.ts";
import { inferencePort } from "./inference/port.ts";
import { closingRole, namingRole, roleProvider } from "./inference/roles.ts";
import type { LiveInference } from "./inference-state.ts";
import { fileKeybindings } from "./keybindings.ts";
import { type DeferredMaterialization, deferredMaterialization } from "./materialize.ts";
import { mcpPanePort } from "./mcp.ts";
import { citationTrail, type MemoryAccess, memoryPanePort } from "./memory.ts";
import { defaultSessionDir, workspaceIdentity, workspaceStateFile } from "./paths.ts";
import { type PresetSwitch, presetsPortFor } from "./presets.ts";
import { compactSessionNow, settleSessionTurn, sweepFlushFor } from "./session-settle.ts";
import { sessionExporter } from "./sessions/export.ts";
import {
  boundSessionCounts,
  type SessionChangeFeed,
  sessionChangeFeed,
  sessionPort,
  sessionTreePort,
} from "./sessions/ports.ts";
import { userConfigDir } from "./user-config.ts";
import { keyworkVersion } from "./version.ts";
import { freshWorkspace, workspaceFile } from "./workspace.ts";
import { ownWorkspace } from "./workspace-ownership.ts";
import { workspacePermissions, workspacePermissionsRecordedAt } from "./workspace-permissions.ts";
import { workspaceSetupPort } from "./workspace-setup.ts";
import {
  botJudgmentFrom,
  sweepWorkspaceOnClose,
  type WorkspaceSweep,
  workspaceSkillEvidence,
} from "./workspace-sweep.ts";
import { type WorkspaceRecall, workspacesPort } from "./workspaces.ts";

export interface PanesLaunch {
  cwd: string;
  projectTrusted: boolean;
  workspaceSlug: string | undefined;
  workspaceRecall: WorkspaceRecall;
  trustStore: TrustStore;
  inference: LiveInference;
  presets: PresetSwitch;
  sessionDir?: string | undefined;
  fresh?: boolean | undefined;
  modelOverride?: string | undefined;
}

export interface PanesSeams {
  createRenderer?: AppOptions["createRenderer"];
  exit?: (code: number) => void;
  reopen?: (slug: string | undefined) => void;
  terminalColors?: () => Promise<TerminalColors | undefined>;
}

export async function openPanes(launch: PanesLaunch, seams: PanesSeams = {}): Promise<void> {
  const ownership = await ownWorkspace(launch);
  try {
    await openOwnedPanes(launch, seams, ownership);
  } catch (cause) {
    ownership.release();
    throw cause;
  }
}

async function openOwnedPanes(
  launch: PanesLaunch,
  seams: PanesSeams,
  ownership: RuntimeOwnership,
): Promise<void> {
  const { cwd, projectTrusted, workspaceSlug } = launch;
  let pendingReopen: { slug: string | undefined } | undefined;
  const requestReopen = (slug: string | undefined): void => {
    pendingReopen = { slug };
  };
  const sessionDir = launch.sessionDir ?? defaultSessionDir(cwd, workspaceSlug);
  const app = await composePanes({
    cwd,
    projectTrusted,
    workspaceSlug,
    sessionDir,
    workspace: workspaceStateStore(cwd, workspaceSlug, launch.fresh === true),
    config: launch.inference.current().config,
    inference: launch.inference,
    presets: launch.presets,
    modelOverride: launch.modelOverride,
    materialize: deferredMaterialization({ cwd, trusted: projectTrusted }),
    workspaces: workspacesPort({
      cwd,
      current: workspaceSlug,
      recall: launch.workspaceRecall,
      requestSwitch: requestReopen,
      sessionDirFor: (slug) => (slug === workspaceSlug ? sessionDir : defaultSessionDir(cwd, slug)),
    }),
    workspaceSetup: workspaceSetupPort({
      cwd,
      workspaceSlug,
      trustStore: launch.trustStore,
      ...(seams.reopen !== undefined && { requestReopen: () => requestReopen(workspaceSlug) }),
    }),
  });
  const exit = seams.exit ?? ((code: number) => process.exit(code));
  const colors = await (seams.terminalColors ?? processTerminalColors)();
  await runApp({
    ...app,
    closers: [...(app.closers ?? []), async () => ownership.release()],
    themes: [systemTheme(colors)],
    ...(seams.createRenderer !== undefined && { createRenderer: seams.createRenderer }),
    exit: (code) => {
      ownership.release();
      if (pendingReopen !== undefined && seams.reopen !== undefined) {
        seams.reopen(pendingReopen.slug);
      } else exit(code);
    },
  });
}

export interface PanesOptions {
  cwd: string;
  projectTrusted: boolean;
  workspaceSlug?: string | undefined;
  sessionDir: string;
  workspace: WorkspacePort;
  config: KeyworkConfig;
  inference?: LiveInference | undefined;
  presets?: PresetSwitch | undefined;
  workspaces?: WorkspacesPort | undefined;
  workspaceSetup?: WorkspaceSetupPort | undefined;
  modelOverride?: string | undefined;
  materialize?: DeferredMaterialization | undefined;
  userRoot?: string | undefined;
  checkpointsGitDir?: string | undefined;
  reportCheckpointsUnavailable?: ((message: string) => void) | undefined;
}

export async function composePanes(options: PanesOptions): Promise<AppOptions> {
  const { cwd, projectTrusted, workspaceSlug, config, materialize, presets } = options;
  const notices = noticeFeed();
  const composition = await composeWorkspace({
    cwd,
    projectTrusted,
    workspaceSlug,
    prompts: config.prompts,
    mcpServers: config.mcpServers,
    repoMap: config.repoMap,
    models: config.models,
    lsp: config.lsp,
    sandbox: config.sandbox,
    onFileSaved: materialize === undefined ? undefined : (path) => materialize.fileSaved(path),
    notice: notices.post,
    memoryDecider: options.inference?.current().memoryDecider,
    userRoot: options.userRoot,
    checkpointsGitDir: options.checkpointsGitDir,
    reportCheckpointsUnavailable: options.reportCheckpointsUnavailable,
  });
  const { checkpoints, extensions, host, mcp, memory } = composition;
  const port = composition.languagePort;
  const citations = citationTrail(memory, () => composition.bootstrap);
  const setup = options.workspaceSetup;
  const stores = new Map<string, SessionStore>();
  const changes = sessionChangeFeed();
  const arcs = arcService({
    cwd,
    trusted: projectTrusted,
    workspaceSlug,
    memory,
    boundSessionCounts: () => boundSessionCounts(options.sessionDir),
    flushFor: (sessionId) => sweepFlushFor(stores.get(sessionId), agents.flushOf(sessionId)),
    closing: closingSeamFor((arc) => closingProviderFor(arc)),
    citedNotes: (slug) => citations.citedNotes(slug),
    lastActivity: (slug) => latestArcActivity(options.sessionDir, slug),
    onReleased: (sessionId) => changes.emit(sessionId),
    unavailable:
      setup === undefined ? undefined : () => readinessNotice(setup.readiness()) ?? arcsUnavailable,
  });
  const botLayers = botMemory({
    cwd,
    projectTrusted,
    workspaceSlug,
    userRoot: options.userRoot ?? homedir(),
    memory,
    roster: extensions.bots,
    bindingOf: (sessionId) => stores.get(sessionId)?.botBinding(),
    skills: extensions.skills,
  });
  await botLayers.prepare();
  const ledger = workspacePermissions({
    cwd,
    projectTrusted,
    workspaceSlug,
    userRoot: options.userRoot,
    user: presets?.resolver,
  });
  const permissions = ledger.resolverFor();
  const attachSession = (store: SessionStore): void => {
    stores.set(store.header.id, store);
    citations.forSession(store.header.id);
    void arcs.attached(store);
    void host.startSession({ reason: sessionReasonFor(store), store });
  };
  const releaseSession = (sessionId: string): void => {
    stores.delete(sessionId);
    agents.release(sessionId);
    arcs.released(sessionId);
    citations.release(sessionId);
    void host.endSession("switch", sessionId);
  };
  const agents = composeAgents(composition, {
    permissions,
    arcs,
    bots: botLayers,
    citations,
    thinking: config.thinking === "on",
    notice: notices.post,
    delegation: {
      storeOf: (sessionId) => stores.get(sessionId),
      attach: attachSession,
      release: releaseSession,
    },
  });
  const bots = botService({
    cwd,
    projectTrusted,
    userRoot: options.userRoot ?? homedir(),
    sessionDir: options.sessionDir,
    roster: extensions.bots,
    namer: () => namingProvider(options),
  });
  const closingProvider = (sessionIds: readonly string[]): Provider | undefined => {
    const state = options.inference?.current();
    const fromRole =
      state === undefined ? undefined : roleProvider(state.runtime, state.config, closingRole);
    if (fromRole !== undefined) return fromRole;
    return sessionIds
      .map((sessionId) => agents.providerOf(sessionId))
      .find((provider) => provider !== undefined);
  };
  const closingProviderFor = (arc: string): Provider | undefined =>
    closingProvider(arcs.bindings.sessionsBoundTo(arc));
  const sweep: WorkspaceSweep = {
    memory,
    skills: () =>
      workspaceSkillEvidence(composition.skills, {
        cwd,
        workspaceSlug,
        userRoot: options.userRoot,
      }),
    bots: botLayers,
    judgmentFor: botJudgmentFrom(closingProvider, () => stores.values()),
  };
  return {
    workspace: options.workspace,
    sessions: sessionPort(options.sessionDir, cwd, {
      checkpointTag: () => checkpoints?.takeTurnTag(),
      turnTrees: checkpoints,
      onAttach: attachSession,
      onRelease: releaseSession,
      onChange: (sessionId) => changes.emit(sessionId),
      onArcBound: (sessionId, arc) => arcs.recordBinding(sessionId, arc),
    }),
    sessionTrees: sessionTreePort(options.sessionDir, changes),
    exportSession: sessionExporter(options.sessionDir, cwd, (sessionId) => stores.get(sessionId)),
    arcs: arcs.port,
    bots,
    afterTurn: settleAfterTurn(stores, agents, changes.emit),
    compact: compactOnRequest(stores, agents, changes.emit),
    spillFile: (sessionId, spillId) => {
      const path = stores.get(sessionId)?.spills().path(spillId);
      return path !== undefined && existsSync(path) ? path : undefined;
    },
    shellEscape: (guard, onDecision) =>
      guardedShellEscape({
        tools: () => coreTools(composition.scope),
        guard,
        permissions,
        onDecision,
      }),
    closers: [
      () => sweepWorkspaceOnClose(sweep),
      ...(mcp === undefined ? [] : [() => mcp.stop()]),
      ...(port === undefined ? [] : [() => port.dispose()]),
      () => closeExtensionHost(host),
    ],
    notices,
    terminalPane: { trusted: projectTrusted },
    extensions: extensionsView(extensions, cwd),
    extensionHost: extensionHostPort(host, composition.hostReport),
    permissions: {
      seat: "pane",
      view: async () => ledger.view(),
      revokeWorkspace: async (rule) => ledger.revokeWorkspace(rule),
      recordedAt: () =>
        workspacePermissionsRecordedAt({ cwd, workspaceSlug, userRoot: options.userRoot }),
    },
    ...themeChoice(config),
    keybindings: fileKeybindings({
      userDir: userConfigDir(),
      projectDir: join(cwd, ".keywork"),
      projectTrusted,
    }),
    ...(config.pointer !== undefined && { pointer: config.pointer }),
    ...(config.masthead !== undefined && { masthead: config.masthead }),
    ...(config.motion !== undefined && { motion: config.motion }),
    ...(config.tips !== undefined && { tips: config.tips }),
    ...(config.scrim !== undefined && { scrim: config.scrim }),
    ...(config.dim !== undefined && { dim: config.dim }),
    ...(config.notifications !== undefined && { notifications: config.notifications }),
    ...(projectTrusted && {
      inbox: reviewInboxFeed(changes, () => stagedCount(memory, botLayers)),
    }),
    bugReport: {
      version: keyworkVersion,
      config: () => config,
      dir: join(options.userRoot ?? homedir(), ".keywork", "bug-reports"),
    },
    doctorReport: async () => {
      const { crashLogFactsAt, doctorReport, renderDoctorReport, workspaceDoctorFacts } =
        await import("./doctor.ts");
      const facts = await workspaceDoctorFacts(cwd, projectTrusted, config);
      return renderDoctorReport(
        doctorReport(detectCapabilities(), options.inference?.current().runtime.registry, {
          ...facts,
          crashLog: crashLogFactsAt(crashLogFile),
          ...(composition.languagePort !== undefined && {
            languageServers: composition.languagePort.facts(),
          }),
        }),
      );
    },
    ...(config.page !== undefined && { page: config.page }),
    ...(checkpoints !== undefined && { checkpoints }),
    diff: diffPort(cwd, projectTrusted, checkpoints),
    ...(projectTrusted && {
      memory: memoryPanePort(memory, arcs.registry, arcs.port.airlock, botLayers),
    }),
    ...(mcp !== undefined && { mcp: mcpPanePort(mcp) }),
    ...(options.workspaces !== undefined && { workspaces: options.workspaces }),
    ...(setup !== undefined && { workspaceSetup: setup }),
    ...(presets !== undefined && {
      presets: presetsPortFor(presets),
      statusLabel: () =>
        [presets.active(), composition.sandbox.status()]
          .filter((word) => word !== undefined)
          .join(" · "),
    }),
    ...(options.inference !== undefined &&
      inferenceSeams(options.inference, options, composition, agents, stores)),
  };
}

function namingProvider(options: PanesOptions): Provider | undefined {
  const state = options.inference?.current();
  if (state === undefined) return undefined;
  const fromRole = roleProvider(state.runtime, state.config, namingRole);
  if (fromRole !== undefined) return fromRole;
  const resolution = state.runtime.resolve({
    override: options.modelOverride,
    default: state.config.model,
  });
  return resolution.ok ? state.runtime.provider(resolution.binding) : undefined;
}

function workspaceStateStore(cwd: string, slug: string | undefined, fresh: boolean): WorkspacePort {
  const store = workspaceFile(workspaceStateFile(workspaceIdentity(cwd, slug)));
  return fresh ? freshWorkspace(store) : store;
}

type InferenceSeams = Required<
  Pick<AppOptions, "agentFactory" | "titler" | "inference" | "connections">
>;

function inferenceSeams(
  inference: LiveInference,
  options: PanesOptions,
  composition: Composition,
  agents: AgentComposition,
  stores: ReadonlyMap<string, SessionStore>,
): InferenceSeams {
  const selection = { override: options.modelOverride, default: options.config.model };
  const agentFactory: AgentFactory = (guard, history, seams, botName) => {
    const bound = inference
      .current()
      .runtime.open({ ...selection, selection: seams?.modelReference });
    const agent = agents.build({
      provider: options.materialize?.wrapProvider(bound.provider) ?? bound.provider,
      guard,
      history,
      bus: seams?.bus,
      sessionId: () => seams?.sessionId(),
      onRetrieval: (disclosure) => seams?.discloseRetrieval(disclosure),
      bot: composition.extensions.bots.find((candidate) => candidate.name === botName),
      spills: () => {
        const sessionId = seams?.sessionId();
        return sessionId === undefined ? undefined : stores.get(sessionId)?.spills();
      },
      pictures: () => {
        const sessionId = seams?.sessionId();
        return sessionId === undefined ? undefined : stores.get(sessionId)?.pictures();
      },
    });
    tapJournal(agent.bus, () => {
      const sessionId = seams?.sessionId();
      return sessionId === undefined ? undefined : stores.get(sessionId);
    });
    return agent;
  };
  return {
    agentFactory,
    titler: (conversation, agent) => suggestTitle(agent.provider, conversation),
    inference: inferencePort({
      registry: () => inference.current().runtime.registry,
      observations: () => inference.current().observations,
    }),
    connections: inference.connections,
  };
}

function settleAfterTurn(
  stores: ReadonlyMap<string, SessionStore>,
  agents: AgentComposition,
  changed: (sessionId: string) => void,
): AfterTurn {
  return async ({ sessionId, history, agent, phase }) => {
    const store = stores.get(sessionId);
    if (store === undefined) return undefined;
    const settlement = await settleSessionTurn({ sessionId, store, agent }, history, phase, agents);
    if (settlement.history !== undefined) changed(sessionId);
    return settlement;
  };
}

function reviewInboxFeed(
  changes: SessionChangeFeed,
  count: () => Promise<number>,
): NonNullable<AppOptions["inbox"]> {
  return {
    subscribe: (listener) => {
      let reported: number | undefined;
      const refresh = (): void => {
        void count().then((waiting) => {
          if (waiting === reported) return;
          reported = waiting;
          listener(waiting);
        });
      };
      const stop = changes.subscribe(refresh);
      refresh();
      return stop;
    },
  };
}

async function stagedCount(memory: MemoryAccess, bots: BotMemory): Promise<number> {
  const workspace = memory();
  const staged = workspace === undefined ? 0 : (await workspace.store.listStaged()).length;
  return staged + (await bots.staged()).length;
}

function compactOnRequest(
  stores: ReadonlyMap<string, SessionStore>,
  agents: AgentComposition,
  changed: (sessionId: string) => void,
): Compactor {
  return async ({ sessionId, agent }, instructions) => {
    const store = stores.get(sessionId);
    if (store === undefined) throw new Error("no session store for this pane");
    const settlement = await compactSessionNow({ sessionId, store, agent }, instructions, agents);
    if (settlement.history !== undefined) changed(sessionId);
    return settlement;
  };
}

function extensionsView(extensions: WorkspaceExtensions, cwd: string): ExtensionsPort {
  return {
    commands: extensions.commands.map((command) => ({
      name: command.name,
      ...(command.description !== undefined && { description: command.description }),
      needsArgs: scanTemplate(command.template).some((segment) => segment.kind === "arguments"),
      render: (args, confirmShell) =>
        renderCommand(
          command.template,
          args,
          commandRuntime(cwd, {
            confirm: (call) => confirmShell((call.arguments as { command: string }).command),
          }),
        ),
    })),
    failures: extensions.failures.map((failure) => `${failure.file}: ${failure.reason}`),
  };
}

function processTerminalColors(): Promise<TerminalColors | undefined> {
  return detectTerminalColors({
    env: process.env,
    tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
    transport: stdioColorTransport(process.stdin, process.stdout),
  });
}

function diffPort(cwd: string, trusted: boolean, checkpoints: Checkpoints | undefined): DiffPort {
  const readFile = workingFileReader(cwd);
  if (!trusted) return { unavailable: untrustedNotice, readFile };
  if (checkpoints !== undefined) return { baseline: checkpointBaseline(checkpoints), readFile };
  if (!existsSync(join(cwd, ".git"))) return { unavailable: noBaselineNotice, readFile };
  return { baseline: gitHeadBaseline(gitRunnerIn(cwd), readFile), readFile };
}

function gitRunnerIn(cwd: string): GitRunner {
  return (args) =>
    new Promise((resolvePromise, rejectPromise) => {
      const child = spawn("git", args, { cwd, windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", rejectPromise);
      child.on("close", (code) => {
        if (code === 0) resolvePromise(stdout);
        else rejectPromise(new Error(`git ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`));
      });
    });
}

function noticeFeed(): NoticeSource & { post: (text: string) => void } {
  const posts = new Set<(text: string) => void>();
  return {
    post: (text) => {
      for (const post of posts) post(text);
    },
    subscribe: (post) => {
      posts.add(post);
      return () => posts.delete(post);
    },
  };
}

function themeChoice(config: KeyworkConfig): Pick<AppOptions, "theme" | "paletteOverrides"> {
  const theme = startupThemeName(config);
  const paletteOverrides = paletteOverridesOf(config);
  return {
    ...(theme !== undefined && { theme }),
    ...(paletteOverrides !== undefined && { paletteOverrides }),
  };
}
