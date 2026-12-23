import type {
  OutsideAgentReport,
  OutsideAgents,
  OutsideMode,
  OutsideModel,
  PlanReading,
  PlanWindow,
} from "@keywork/engine";

export interface AgentReportsOptions {
  agents: OutsideAgents;
  changed(): void;
  quietMs?: number | undefined;
  now?: (() => number) | undefined;
}

export interface AgentReports {
  latest(): readonly OutsideAgentReport[] | undefined;
  check(): Promise<void>;
  close(): void;
}

export const agentReportsQuietMs = 60_000;

export function followAgentReports(options: AgentReportsOptions): AgentReports {
  const now = options.now ?? Date.now;
  const quietMs = options.quietMs ?? agentReportsQuietMs;
  let latest = options.agents.last?.()?.map(agentRow);
  let told: Said | undefined;
  let toldAt = Number.NEGATIVE_INFINITY;
  let asking: Promise<void> | undefined;
  let later: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const tell = () => {
    later = undefined;
    const says = latest === undefined ? undefined : whatItSays(latest);
    if (closed || (says?.things === told?.things && says?.amounts === told?.amounts)) return;
    told = says;
    toldAt = now();
    options.changed();
  };
  // How much is used changes all the time and can wait. A program, a model or a limit cannot.
  const tellInTime = () => {
    if (latest !== undefined && whatItSays(latest).things !== told?.things) {
      clearTimeout(later);
      return tell();
    }
    if (later !== undefined) return;
    const wait = toldAt + quietMs - now();
    if (wait <= 0) return tell();
    later = setTimeout(tell, wait);
    later.unref?.();
  };
  const ask = async () => {
    const reports = await options.agents.report().catch(() => undefined);
    if (reports === undefined) return;
    // One program may have said more while another was still being asked.
    latest = (options.agents.last?.() ?? reports).map(agentRow);
    tellInTime();
  };

  const check = () => {
    asking ??= ask().finally(() => {
      asking = undefined;
    });
    return asking;
  };
  const heard = () => {
    const known = options.agents.last?.();
    if (known === undefined) return void check();
    latest = known.map(agentRow);
    tellInTime();
  };
  const unfollow = options.agents.follow?.(heard);

  return {
    latest: () => latest,
    check,
    close: () => {
      closed = true;
      unfollow?.();
      clearTimeout(later);
    },
  };
}

function agentRow(report: OutsideAgentReport): OutsideAgentReport {
  const { id, label, program, version, standing, detail, models, modes, plan } = report;
  return {
    id,
    label,
    program,
    ...(version !== undefined && { version }),
    standing,
    ...(detail !== undefined && { detail }),
    models: models.map(modelRow),
    ...(modes !== undefined && { modes: modes.map(modeRow) }),
    ...(plan !== undefined && { plan: planRow(plan) }),
  };
}

function modelRow(model: OutsideModel): OutsideModel {
  const { id, label, note, efforts, startingEffort, starting } = model;
  return {
    id,
    label,
    ...(note !== undefined && { note }),
    efforts: [...efforts],
    ...(startingEffort !== undefined && { startingEffort }),
    ...(starting !== undefined && { starting }),
  };
}

function modeRow({ id, label, note, starting }: OutsideMode): OutsideMode {
  return {
    id,
    label,
    ...(note !== undefined && { note }),
    ...(starting !== undefined && { starting }),
  };
}

function planRow({ label, windows, readAt }: PlanReading): PlanReading {
  return { ...(label !== undefined && { label }), windows: windows.map(windowRow), readAt };
}

function windowRow({ id, label, usedPercent, resetsAt, model }: PlanWindow): PlanWindow {
  return {
    id,
    label,
    usedPercent,
    ...(resetsAt !== undefined && { resetsAt }),
    ...(model !== undefined && { model }),
  };
}

interface Said {
  readonly things: string;
  readonly amounts: string;
}

function whatItSays(reports: readonly OutsideAgentReport[]): Said {
  const things = reports.map(({ id, standing, models, modes = [], plan }) => ({
    id,
    standing,
    models: models.map((model) => model.id),
    modes: modes.map((mode) => [mode.id, mode.note]),
    limits: plan?.windows.map((limit) => [limit.id, limit.model]),
  }));
  const amounts = reports.map(({ plan }) =>
    plan?.windows.map(({ usedPercent }) => Math.floor(usedPercent)),
  );
  return { things: JSON.stringify(things), amounts: JSON.stringify(amounts) };
}
