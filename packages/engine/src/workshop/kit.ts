import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface WorkshopKit {
  readonly spec: string;
  readonly remake: string;
  readonly everyday: string;
}

declare const KEYWORK_WORKSHOP_KIT: WorkshopKit | undefined;

const carried = typeof KEYWORK_WORKSHOP_KIT === "undefined" ? undefined : KEYWORK_WORKSHOP_KIT;
export const workshopKitDir = fileURLToPath(new URL("../../../../agentbox/sbx/", import.meta.url));

export async function everydayText(directory?: string): Promise<string | undefined> {
  if (directory === undefined && carried !== undefined) return carried.everyday;
  return readFile(join(directory ?? workshopKitDir, "everyday.json"), "utf8").catch(
    () => undefined,
  );
}

// sbx is a separate executable and cannot open files in Bun's virtual filesystem.
export async function withWorkshopKit<T>(
  directory: string | undefined,
  use: (path: string) => Promise<T>,
): Promise<T> {
  if (directory !== undefined || carried === undefined) return use(directory ?? workshopKitDir);
  const path = await mkdtemp(join(tmpdir(), "keywork-workshop-kit-"));
  try {
    const options = { flag: "wx", mode: 0o600 };
    await mkdir(join(path, "again"), { mode: 0o700 });
    await writeFile(join(path, "spec.yaml"), carried.spec, options);
    await writeFile(join(path, "again", "spec.yaml"), carried.remake, options);
    await writeFile(join(path, "everyday.json"), carried.everyday, options);
    return await use(path);
  } finally {
    // A cleanup failure cannot invalidate a workshop already created or mask a refusal.
    await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch((cause: unknown) => {
      process.emitWarning(`Unable to remove the temporary workshop kit: ${String(cause)}`);
    });
  }
}
