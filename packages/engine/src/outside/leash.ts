export interface Leash {
  end(): void;
}

export class Leashes {
  private jobs: JobCalls | undefined;
  private loading: Promise<void> | undefined;
  private told = false;

  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly load: () => Promise<JobCalls> = loadJobs,
  ) {}

  ready(): Promise<void> {
    this.loading ??= this.platform === "win32" ? this.open() : Promise.resolve();
    return this.loading;
  }

  hold(pid: number | undefined, notice?: (text: string) => void): Leash | undefined {
    if (this.platform !== "win32" || pid === undefined) return undefined;
    const leash = this.jobs === undefined ? undefined : leashedBy(this.jobs, pid);
    if (leash === undefined && !this.told) {
      this.told = true;
      notice?.(untied);
    }
    return leash;
  }

  private async open(): Promise<void> {
    this.jobs = await this.load().catch(() => undefined);
  }
}

const untied =
  "Windows would not tie outside agent programs to the engine · if the engine is ended by force, one may go on working by itself";

type Handle = number | bigint;

export interface JobCalls {
  create(): Handle;
  endWithOwner(job: Handle): boolean;
  hold(job: Handle, pid: number): boolean;
  end(job: Handle): void;
  release(job: Handle): void;
}

const extendedLimits = 9;
const extendedLimitsBytes = 144;
const limitFlagsOffset = 16;
const killWhenClosed = 0x2000;
const mayTerminateAndAssign = 0x0101;

function leashedBy(jobs: JobCalls, pid: number): Leash | undefined {
  const job = jobs.create();
  if (!job) return undefined;
  if (!jobs.endWithOwner(job) || !jobs.hold(job, pid)) {
    jobs.release(job);
    return undefined;
  }
  let ended = false;
  return {
    end: () => {
      if (ended) return;
      ended = true;
      jobs.end(job);
      jobs.release(job);
    },
  };
}

async function loadJobs(): Promise<JobCalls> {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const { symbols } = dlopen("kernel32.dll", {
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
    SetInformationJobObject: {
      args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
    AssignProcessToJobObject: { args: [FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    TerminateJobObject: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  return {
    create: () => symbols.CreateJobObjectW(null, null),
    endWithOwner: (job) => {
      const limits = new Uint8Array(extendedLimitsBytes);
      new DataView(limits.buffer).setUint32(limitFlagsOffset, killWhenClosed, true);
      return (
        symbols.SetInformationJobObject(job, extendedLimits, ptr(limits), limits.byteLength) !== 0
      );
    },
    hold: (job, pid) => {
      const owned = symbols.OpenProcess(mayTerminateAndAssign, 0, pid);
      if (!owned) return false;
      const held = symbols.AssignProcessToJobObject(job, owned) !== 0;
      symbols.CloseHandle(owned);
      return held;
    },
    end: (job) => void symbols.TerminateJobObject(job, 1),
    release: (job) => void symbols.CloseHandle(job),
  };
}
