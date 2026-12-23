import { rmSync } from "node:fs";
import { join } from "node:path";
import { type JsonFileStore, jsonFileStore } from "@keywork/shared";
import { z } from "zod";
import type { OutsideAgentReport } from "./types.ts";

/** Keeps the last word of each program, so that the next start has it before any is asked. */
export interface ReadingShelf {
  take(agent: string): OutsideAgentReport | undefined;
  put(report: OutsideAgentReport): void;
  clear(agent: string): void;
}

export function readingShelf(dir: string): ReadingShelf {
  const kept = (agent: string): JsonFileStore<OutsideAgentReport | undefined> =>
    jsonFileStore({
      file: join(dir, `${agent}.json`),
      mode: "lenient",
      private: true,
      validate: (data) => {
        const read = keptReport.safeParse(data);
        return read.success && read.data.id === agent ? read.data : undefined;
      },
    });
  return {
    take: (agent) => kept(agent).read(),
    put: (report) => kept(report.id).write(keptReport.parse(report)),
    clear: (agent) => rmSync(kept(agent).file, { force: true }),
  };
}

const about = { id: z.string(), label: z.string(), note: z.string().exactOptional() };

// What is not named here is left behind, so nothing about an account can reach the disk.
const keptReport = z.object({
  id: z.string(),
  label: z.string(),
  program: z.string(),
  version: z.string().exactOptional(),
  standing: z.literal("ready"),
  detail: z.string().exactOptional(),
  models: z.array(
    z.object({
      ...about,
      efforts: z.array(z.string()),
      startingEffort: z.string().exactOptional(),
      starting: z.boolean().exactOptional(),
    }),
  ),
  modes: z.array(z.object({ ...about, starting: z.boolean().exactOptional() })).exactOptional(),
  plan: z
    .object({
      label: z.string().exactOptional(),
      windows: z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          usedPercent: z.number(),
          resetsAt: z.iso.datetime().exactOptional(),
          model: z.string().exactOptional(),
        }),
      ),
      readAt: z.iso.datetime(),
    })
    .exactOptional(),
});
