import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";

export const turnBeatMs = 10_000;

export const turnStaleMs = 60_000;

export const turnWaitMs = 1_000;

export interface TurnLease {
  keepAwake(beat: () => Promise<void>): void;
  release(): Promise<void>;
}

export interface SharingClaim {
  release(): Promise<void>;
}

export interface TurnRegistryOptions {
  readonly stateDir: string;
  readonly now?: () => number;
  readonly pause?: (ms: number) => Promise<void>;
  readonly beatMs?: number;
}

export class TurnRegistry {
  private readonly now: () => number;
  private readonly pause: (ms: number) => Promise<void>;
  private readonly beatMs: number;

  constructor(private readonly options: TurnRegistryOptions) {
    this.now = options.now ?? Date.now;
    this.pause = options.pause ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.beatMs = options.beatMs ?? turnBeatMs;
  }

  async hold(workshop: string): Promise<TurnLease> {
    const file = join(this.turnsDir(workshop), `${process.pid}-${randomBytes(4).toString("hex")}`);
    for (;;) {
      await this.untilNotSharing(workshop);
      await mkdir(this.turnsDir(workshop), { recursive: true });
      await touch(file);
      if (!(await this.sharing(workshop))) break;
      await rm(file, { force: true });
    }
    return this.leaseOn(file);
  }

  async claimSharing(workshop: string): Promise<SharingClaim | undefined> {
    const file = this.sharingFile(workshop);
    await mkdir(join(this.options.stateDir, "workshops", workshop), { recursive: true });
    if (await this.fresh(file)) return undefined;
    if ((await stat(file).catch(() => undefined)) !== undefined) await rm(file, { force: true });
    const claimed = await open(file, "wx").then(
      async (handle) => {
        await handle.close();
        return true;
      },
      () => false,
    );
    if (!claimed) return undefined;
    const beat = setInterval(() => void touch(file).catch(() => undefined), this.beatMs);
    beat.unref?.();
    return {
      release: async () => {
        clearInterval(beat);
        await rm(file, { force: true });
      },
    };
  }

  async untilNotSharing(workshop: string): Promise<void> {
    while (await this.sharing(workshop)) await this.pause(turnWaitMs);
  }

  async untilNoTurns(workshop: string): Promise<void> {
    while ((await this.running(workshop)) > 0) await this.pause(turnWaitMs);
  }

  async running(workshop: string): Promise<number> {
    const dir = this.turnsDir(workshop);
    const names = await readdir(dir).catch(() => []);
    const fresh = await Promise.all(names.map((name) => this.fresh(join(dir, name))));
    return fresh.filter(Boolean).length;
  }

  sharing(workshop: string): Promise<boolean> {
    return this.fresh(this.sharingFile(workshop));
  }

  private leaseOn(file: string): TurnLease {
    let awake: (() => Promise<void>) | undefined;
    let beating: Promise<void> = Promise.resolve();
    const beat = setInterval(() => {
      beating = beating
        .then(() => touch(file))
        .then(() => awake?.())
        .catch(() => undefined);
    }, this.beatMs);
    beat.unref?.();
    return {
      keepAwake: (keep) => {
        awake = keep;
      },
      release: async () => {
        clearInterval(beat);
        awake = undefined;
        await beating;
        await rm(file, { force: true });
      },
    };
  }

  private async fresh(file: string): Promise<boolean> {
    const found = await stat(file).catch(() => undefined);
    return found !== undefined && this.now() - found.mtimeMs < turnStaleMs;
  }

  private turnsDir(workshop: string): string {
    return join(this.options.stateDir, "workshops", workshop, "turns");
  }

  private sharingFile(workshop: string): string {
    return join(this.options.stateDir, "workshops", workshop, "sharing");
  }
}

async function touch(file: string): Promise<void> {
  const at = new Date();
  await utimes(file, at, at).catch(async () => {
    const handle = await open(file, "a");
    await handle.close();
  });
}
