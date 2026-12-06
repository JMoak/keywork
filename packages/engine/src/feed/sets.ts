import type { FeedFile, FeedSet, FeedState, FeedThing, FeedWork, KeptThing } from "./types.ts";

export const defaultDiffsAtMost = 3;

export function setOf(work: FeedWork, state: FeedState): FeedSet | null {
  if (work.things.length > 0) return keptSetOf(work.things);
  const planned = plannedThingsOf(work, state);
  return planned.length === 0 ? null : { by: "engine", out: false, things: planned };
}

export function plannedThingsOf(work: FeedWork, state: FeedState): FeedThing[] {
  if (work.about.kind === "memory") return [planned("pane", "memory", "Memory")];
  if (work.about.kind === "honour" || work.about.kind === "upkeep") return [];
  if (work.session === null)
    return work.about.kind === "chore" ? [planned("chore", work.about.routineId, work.title)] : [];
  const conversation = planned("thread", work.session, work.title);
  if (state !== "delivered" || work.delivery === null) return [conversation];
  return [...diffsOf(work.session, work.delivery, work.files), conversation];
}

export function changedFileRef(session: string, delivery: string, path: string): string {
  const query = new URLSearchParams({ path, delivery });
  return `/sessions/${encodeURIComponent(session)}/changes/file?${query.toString()}`;
}

function keptSetOf(things: readonly KeptThing[]): FeedSet {
  return {
    by: things.some(({ by }) => by === "creature") ? "creature" : "engine",
    out: things.some(({ standing }) => standing === "out"),
    things: things.map(({ setting, standing, kind, ref, title }) => ({
      setting,
      standing,
      kind,
      ref,
      title,
    })),
  };
}

function diffsOf(session: string, delivery: string, files: readonly FeedFile[]): FeedThing[] {
  return [...files]
    .sort((left, right) => linesOf(right) - linesOf(left) || left.path.localeCompare(right.path))
    .slice(0, defaultDiffsAtMost)
    .map((file) => planned("diff", changedFileRef(session, delivery, file.path), file.path));
}

function linesOf({ added, deleted }: FeedFile): number {
  return added + deleted;
}

function planned(kind: FeedThing["kind"], ref: string, title: string): FeedThing {
  return { setting: null, standing: "planned", kind, ref, title };
}
