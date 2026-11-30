import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CliRunner, Outcome } from "./runner.ts";
import { healthIn } from "./sbx-output.ts";

export interface SelfCheckFacts {
  readonly kitDir: string;
  readonly template: string;
  readonly kitHosts: readonly string[];
}

export type SelfCheckResult =
  | { readonly passed: true; readonly checkedAt: string }
  | { readonly passed: false; readonly check: string; readonly checkedAt: string };

export const selfCheckHost = "selfcheck.stead.invalid";

export async function checkSeal(run: CliRunner, facts: SelfCheckFacts): Promise<SelfCheckResult> {
  const name = `stead-qualify-${randomBytes(3).toString("hex")}`;
  const placeholder = `sbx-cs-stead-${randomBytes(9).toString("hex")}`;
  const value = `not-a-key-stead-q-${randomBytes(4).toString("hex")}`;
  const sbx = (args: string[], input?: string): Promise<Outcome> =>
    run({ args, timeoutMs: 15 * 60_000, ...(input !== undefined && { input }) });
  const checkedAt = new Date().toISOString();
  const failed = (check: string): SelfCheckResult => ({ passed: false, check, checkedAt });
  const created = await sbx([
    "--no-input",
    "create",
    "--name",
    name,
    "--skills=off",
    "--pull",
    "missing",
    "--no-progress",
    "--cpus",
    "1",
    "--memory",
    "1g",
    "-e",
    `STEAD_SELFCHECK_KEY=${placeholder}`,
    "--kit-arg",
    `image=${facts.template}`,
    facts.kitDir,
  ]);
  if (created.code !== 0) return failed("create from the kit");
  try {
    for (const host of facts.kitHosts) {
      if ((await sbx(["policy", "deny", "network", "--sandbox", name, host])).code !== 0) {
        return failed("deny the setup hosts");
      }
    }
    const allowed = ["policy", "allow", "network", "--sandbox", name, selfCheckHost];
    if ((await sbx([...allowed, "--method", "GET"])).code !== 0) return failed("allow one host");
    const handed = await sbx(
      [
        ...["secret", "set-custom", "--sandbox", name, "--host", selfCheckHost],
        ...["--env", "STEAD_SELFCHECK_KEY", "--placeholder", placeholder, "--value-stdin"],
      ],
      value,
    );
    if (handed.code !== 0) return failed("hand over a credential on stdin");
    const decides = async (args: string[]): Promise<boolean | undefined> => {
      const answer = await sbx(["policy", "check", ...args, "--sandbox", name, "--json"]);
      return allowedIn(answer.stdout);
    };
    const url = `https://${selfCheckHost}/`;
    if ((await decides(["http", "--method", "GET", url])) !== true)
      return failed("GET to the allowed host");
    if ((await decides(["http", "--method", "POST", url])) !== false) return failed("POST refused");
    if ((await decides(["network", `${selfCheckHost}:22`])) !== false)
      return failed("non-HTTP refused");
    const setup = facts.kitHosts[0];
    if (setup !== undefined && (await decides(["network", `${setup}:80`])) !== false) {
      return failed("setup host denied after sealing");
    }
    const seen = await sbx([
      "exec",
      name,
      "--",
      "sh",
      "-c",
      "printenv STEAD_SELFCHECK_KEY; exit 7",
    ]);
    if (seen.code !== 7) return failed("exit code passes through exec");
    if (seen.stdout.trim() !== placeholder || seen.stdout.includes(value)) {
      return failed("only the placeholder is inside");
    }
    if (healthIn((await sbx(["ls", "--json"])).stdout, name) !== "up")
      return failed("ls reads it running");
    if ((await sbx(["stop", name])).code !== 0) return failed("stop");
    if (healthIn((await sbx(["ls", "--json"])).stdout, name) !== "resting")
      return failed("ls reads it stopped");
    return { passed: true, checkedAt };
  } catch {
    return failed("read what sbx printed");
  } finally {
    await sbx(["rm", "--force", name]);
  }
}

export interface QualifiedLedger {
  read(version: string): Promise<SelfCheckResult | undefined>;
  write(version: string, result: SelfCheckResult): Promise<void>;
}

export function qualifiedLedger(stateDir: string): QualifiedLedger {
  const file = join(stateDir, "sbx-qualified.json");
  const all = async (): Promise<Record<string, SelfCheckResult>> =>
    readFile(file, "utf8").then(
      (text) => JSON.parse(text) as Record<string, SelfCheckResult>,
      () => ({}),
    );
  return {
    read: async (version) => (await all())[version],
    write: async (version, result) => {
      await writeFile(
        file,
        `${JSON.stringify({ ...(await all()), [version]: result }, null, 2)}\n`,
      );
    },
  };
}

function allowedIn(output: string): boolean | undefined {
  try {
    const allowed = (JSON.parse(output) as { allowed?: unknown }).allowed;
    return typeof allowed === "boolean" ? allowed : undefined;
  } catch {
    return undefined;
  }
}
