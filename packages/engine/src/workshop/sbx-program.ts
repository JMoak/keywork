import { existsSync } from "node:fs";
import { delimiter, join, win32 } from "node:path";

export interface ProgramSearch {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (path: string) => boolean;
}

export function sbxProgram(search: ProgramSearch = {}): string {
  const env = search.env ?? process.env;
  const platform = search.platform ?? process.platform;
  const exists = search.exists ?? existsSync;
  if (onPath(env, platform, exists)) return "sbx";
  return installedCopies(env, platform).find(exists) ?? "sbx";
}

function onPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean,
): boolean {
  const separator = platform === "win32" ? ";" : delimiter;
  const folders = (pathOf(env) ?? "").split(separator).filter((folder) => folder !== "");
  const names = platform === "win32" ? ["sbx.exe", "sbx.cmd"] : ["sbx"];
  const joined = platform === "win32" ? win32.join : join;
  return folders.some((folder) => names.some((name) => exists(joined(folder, name))));
}

function installedCopies(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  switch (platform) {
    case "win32":
      return env.LOCALAPPDATA === undefined
        ? []
        : [win32.join(env.LOCALAPPDATA, "DockerSandboxes", "bin", "sbx.exe")];
    case "darwin":
      return ["/opt/homebrew/bin/sbx", "/usr/local/bin/sbx"];
    default:
      return [
        ...(env.HOME === undefined ? [] : [join(env.HOME, ".local", "bin", "sbx")]),
        "/usr/local/bin/sbx",
        "/usr/bin/sbx",
      ];
  }
}

function pathOf(env: NodeJS.ProcessEnv): string | undefined {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  return key === undefined ? undefined : env[key];
}
