import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildDefines } from "./targets.ts";

it("the compiled engine gives sbx the original kit at qualification, creation and remake away from its checkout", () => {
  const home = mkdtempSync(join(tmpdir(), "keywork-carried-kit-"));
  try {
    const binary = join(home, process.platform === "win32" ? "probe.exe" : "probe");
    const entry = fileURLToPath(new URL("workshop-probe.ts", import.meta.url));
    execFileSync(
      "bun",
      ["build", "--compile", ...buildDefines("0.0.0-test"), entry, "--outfile", binary],
      { timeout: 60_000 },
    );
    const output = execFileSync(binary, [], {
      cwd: home,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home },
    });
    const read = (path: string) =>
      readFileSync(new URL(`../../agentbox/sbx/${path}`, import.meta.url), "utf8");
    const kit = read("spec.yaml");
    const everyday = read("everyday.json");
    expect(JSON.parse(output)).toEqual({
      observed: [kit, everyday, kit, everyday, read("again/spec.yaml")],
      everyday: JSON.parse(everyday).hosts,
    });
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 120_000);
