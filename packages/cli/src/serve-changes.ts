import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type PathTurn,
  scopeContains,
  sessionBaseline,
  sessionFilesAt,
  type ToolScope,
  type TurnProgress,
  type TurnSession,
  type TurnTrees,
  turnFactsOf,
  turnProgressAlong,
  turnsAlong,
  workAcross,
} from "@keywork/engine";
import {
  type ChangesSource,
  FileTooLargeError,
  maxFileBytes,
  WorkspaceScopeError,
} from "@keywork/server";

export const sessionStartBaseline = "session start";

export interface CheckpointTrees extends TurnTrees {
  contentAt(tree: string, path: string): Promise<string | undefined>;
}

export function sessionChanges(
  trees: CheckpointTrees,
  scope: ToolScope,
  session: TurnSession,
): ChangesSource {
  const after = (path: string) => readWorkingFile(workingFileAt(scope, path), path);
  return {
    label: sessionStartBaseline,
    changes: async () => sessionFilesAt(trees, session, await trees.snapshot()),
    before: async (path) => {
      const baseline = sessionBaseline(session);
      return baseline === undefined ? after(path) : trees.contentAt(baseline, path);
    },
    after,
  };
}

export function deliveryChanges(
  trees: CheckpointTrees,
  scope: ToolScope,
  session: TurnSession,
  delivery: string,
): ChangesSource | "no-baseline" | "no-delivery" {
  const path = session.store.activePath();
  const turns = turnsAlong(path);
  const at = turns.findIndex(({ facts }) => facts?.delivery === delivery);
  const turn = turns[at];
  if (turn?.facts === undefined) return "no-delivery";
  const { facts } = turn;
  const from = startOfDelivery(turns, turn, turnProgressAlong(path));
  if (from === undefined) return "no-baseline";
  const until = turns.slice(at + 1).find(({ prompt }) => prompt.checkpoint !== undefined)
    ?.prompt.checkpoint;
  return {
    label: `delivery ${delivery}`,
    changes: async () =>
      (await workAcross(path, trees, facts, false)).files.map((file) => ({
        ...file,
        turn: turn.turn,
      })),
    before: (path) => trees.contentAt(from, path),
    after: (path) =>
      until === undefined
        ? readWorkingFile(workingFileAt(scope, path), path)
        : trees.contentAt(until, path),
  };
}

function startOfDelivery(
  turns: readonly PathTurn[],
  delivering: PathTurn,
  progress: ReadonlyMap<string, TurnProgress>,
): string | undefined {
  const carried = progress.get(delivering.prompt.id)?.carries ?? [];
  const across = [...turns.filter(({ prompt }) => carried.includes(prompt.id)), delivering];
  return across
    .map(
      ({ prompt, facts }) =>
        prompt.checkpoint ?? progress.get(prompt.id)?.checkpoint ?? facts?.checkpoint,
    )
    .find((tree) => tree !== undefined);
}

export async function pathsTouchedSince(
  trees: TurnTrees,
  session: TurnSession,
  since: string,
  tree: string,
): Promise<ReadonlySet<string>> {
  const settled = session.store.entries().flatMap((entry) => {
    const facts = turnFactsOf(entry);
    return facts === undefined || entry.timestamp <= since ? [] : facts.files;
  });
  const open = session.openCheckpoint?.();
  const running = open === undefined ? [] : await trees.filesBetween(open, tree);
  return new Set([...settled, ...running].map((file) => file.path));
}

function workingFileAt(scope: ToolScope, path: string): string {
  const target = resolve(scope.cwd, path);
  if (!scopeContains(scope, target)) throw new WorkspaceScopeError(path);
  return target;
}

async function readWorkingFile(target: string, shown: string): Promise<string | undefined> {
  const info = await stat(target).catch(() => undefined);
  if (info === undefined || !info.isFile()) return undefined;
  if (info.size > maxFileBytes) throw new FileTooLargeError(shown, info.size);
  return readFile(target, "utf8").catch(() => undefined);
}
