import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findProgram } from "../outside/program.ts";

type Fixture = "outside-fixture.ts" | "outside-claude-fixture.ts";

export function installFixture<Script>(
  dir: string,
  name: string,
  fixture: Fixture,
  script: Script,
) {
  const play = (played: Script) => writeFileSync(join(dir, "script.json"), JSON.stringify(played));
  play(script);

  const entry = `process.argv.splice(2, 0, ${JSON.stringify(dir)});\n${programText(fixture)}`;
  writeFileSync(join(dir, `${name}.mjs`), entry);
  if (process.platform === "win32") writeFileSync(join(dir, `${name}.cmd`), packageShim(name));
  else writeFileSync(join(dir, name), posixShim(join(dir, `${name}.mjs`)), { mode: 0o755 });
  const searchPath = [dir, dirname(process.execPath)].join(delimiter);
  const command = findProgram(name, { PATH: searchPath });
  if (command === undefined) throw new Error(`${name} could not be installed in ${dir}`);
  return {
    searchPath,
    command,
    play,
    pids: () => linesIn(join(dir, "pids")).map(Number),
  };
}

export function fixtureLines<Line>(file: string): Line[] {
  return linesIn(file).map((line) => JSON.parse(line) as Line);
}

const prepared = new Map<Fixture, string>();

function programText(fixture: Fixture): string {
  const existing = prepared.get(fixture);
  if (existing !== undefined) return existing;

  const text = prepare(new URL(fixture, import.meta.url));
  prepared.set(fixture, text);
  return text;
}

function prepare(source: URL): string {
  const bun = process.versions.bun ? process.execPath : "bun";
  try {
    return execFileSync(bun, ["build", "--target=node", "--no-bundle", fileURLToPath(source)], {
      encoding: "utf8",
      timeout: 10_000,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return `await import(${JSON.stringify(source.href)});\n`;
  }
}

function packageShim(name: string): string {
  return ["@ECHO off", "SETLOCAL", "SET dp0=%~dp0", `"node"  "%dp0%\\${name}.mjs" %*`, ""].join(
    "\r\n",
  );
}

function posixShim(entry: string): string {
  return `#!/bin/sh\nexec '${process.execPath}' '${entry}' "$@"\n`;
}

function linesIn(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "");
}
