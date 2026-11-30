import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { gt, valid } from "semver";

export function verifyPublishedVersion(manifest: unknown, version: string, sha: string): void {
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("name" in manifest) ||
    manifest.name !== "keywork-cli" ||
    !("version" in manifest) ||
    manifest.version !== version ||
    !("gitHead" in manifest) ||
    manifest.gitHead !== sha
  ) {
    throw new Error(`Published keywork-cli@${version} does not match source ${sha}`);
  }
}

export async function publishedVersion(
  version: string,
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<unknown | undefined> {
  const response = await request(`https://registry.npmjs.org/keywork-cli/${version}`, {
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`npm registry returned ${response.status} for ${version}`);
  return response.json();
}

// A publish that npm accepts is the proof of publication. npm can take minutes to list a new
// version, and the next release's plan refuses to start until this one is listed, so nothing
// waits for it here.
async function publish(version: string, sha: string): Promise<void> {
  const source = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (source !== sha) throw new Error(`Checked-out source ${source} does not match ${sha}`);
  const manifestPath = "dist/npm/package.json";
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (
    manifest.name !== "keywork-cli" ||
    manifest.version !== version ||
    manifest.private === true ||
    manifest.repository?.url !== "git+https://github.com/JMoak/keywork.git"
  ) {
    throw new Error("Built npm package does not match the release plan");
  }
  const existing = await publishedVersion(version);
  if (existing !== undefined) {
    verifyPublishedVersion(existing, version, sha);
    console.log(`keywork-cli@${version} is already published from ${sha}`);
    return;
  }
  const latest = registryVersion(await publishedVersion("latest"));
  if (gt(latest, version)) throw new Error(`Refusing to replace npm latest ${latest}`);
  manifest.gitHead = sha;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  execFileSync("npm", ["pack", "--dry-run"], { cwd: "dist/npm", stdio: "inherit" });
  execFileSync(
    "npm",
    ["publish", "--access", "public", "--tag", "latest", "--loglevel", "verbose"],
    {
      cwd: "dist/npm",
      stdio: "inherit",
    },
  );
}

function registryVersion(latest: unknown): string {
  if (
    typeof latest !== "object" ||
    latest === null ||
    !("name" in latest) ||
    latest.name !== "keywork-cli" ||
    !("version" in latest) ||
    typeof latest.version !== "string" ||
    !valid(latest.version)
  ) {
    throw new Error("Cannot determine the current npm latest version");
  }
  return latest.version;
}

if (import.meta.main) {
  const version = process.env.RELEASE_VERSION;
  const sha = process.env.RELEASE_SHA;
  if (!version || !sha) throw new Error("RELEASE_VERSION and RELEASE_SHA are required");
  await publish(version, sha);
}
