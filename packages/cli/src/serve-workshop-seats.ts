import {
  type CreatureHandle,
  CreatureProjectError,
  CreatureRegistry,
  hostWorkshop,
  insidePathOf,
  isRefused,
  type SessionStore,
  shareOf,
  type Workshops,
} from "@keywork/engine";
import { toError } from "@keywork/shared";
import type { CreatureSeat } from "./compose.ts";
import { existingManagedHome, workspaceIdentity } from "./paths.ts";
import { projectThreadTag } from "./serve-visiting.ts";

export interface ProjectSeatOptions {
  readonly cwd: string;
  readonly userRoot: string;
  readonly workshops: Pick<Workshops, "list" | "seat">;
  readonly notice: (text: string) => void;
}

export function projectThreadSeats(
  options: ProjectSeatOptions,
): (store: SessionStore) => Promise<CreatureSeat | undefined> {
  return async (store) => {
    const tag = projectThreadTag(store.entries());
    if (tag === undefined) return undefined;
    const workshop = await homeWorkshopOf(options.userRoot, tag.creature);
    const kind =
      workshop === undefined || workshop === hostWorkshop
        ? "host"
        : (await options.workshops.list()).find((view) => view.id === workshop)?.substrate;
    if (kind === "host" || workshop === undefined) return bareProjectSeat(tag.creature.slug);
    const seat = await options.workshops.seat(workshop, {
      folder: options.cwd,
      since: store.header.timestamp,
      session: store.header.id,
    });
    if (isRefused(seat) || kind === undefined) {
      const why = isRefused(seat) ? seat.error : `workshop ${workshop} is not on this node`;
      options.notice(`${tag.creature.slug}'s project thread has no workshop to run in: ${why}`);
      return unseatedProjectSeat(tag.creature.slug, workshop, why);
    }
    const { tools, ...turns } = seat;
    return {
      workshop,
      worksOnACopy: false,
      sealed: true,
      workshopTools: tools,
      workshopTurns: turns,
      injection: () => sealedProjectLine(tag.creature.slug, workshop, insidePathOf(options.cwd)),
    };
  };
}

export interface ProjectShareOptions {
  readonly registry: Pick<CreatureRegistry, "read">;
  readonly workshops: Pick<Workshops, "list" | "share">;
  readonly limits: Parameters<typeof shareOf>[1];
  readonly notice: (text: string) => void;
}

export function projectSharing(
  options: ProjectShareOptions,
): (creature: string, folder: string) => Promise<void> {
  return async (creature, folder) => {
    const workshop = (await options.registry.read(creature))?.file.workshop;
    if (workshop === undefined || workshop === hostWorkshop) return;
    const view = (await options.workshops.list()).find((each) => each.id === workshop);
    if (view === undefined || view.substrate === "host") return;
    const verdict = shareOf(folder, options.limits);
    if (verdict.kind === "refused") throw new CreatureProjectError(verdict.code, verdict.words);
    let claimed: () => void = () => undefined;
    const taken = new Promise<void>((resolve) => {
      claimed = resolve;
    });
    const sharing = options.workshops.share(workshop, folder, claimed);
    void sharing.then(
      (outcome) => {
        if (isRefused(outcome)) {
          options.notice(`${creature}'s workshop was not given ${folder}: ${outcome.error}`);
        }
      },
      (cause: unknown) =>
        options.notice(`${creature}'s workshop was not given ${folder}: ${toError(cause).message}`),
    );
    await Promise.race([taken, sharing]);
  };
}

async function homeWorkshopOf(
  userRoot: string,
  creature: CreatureHandle,
): Promise<string | undefined> {
  const home = existingManagedHome(userRoot);
  if (home === undefined || workspaceIdentity(home) !== creature.workspace) return undefined;
  const registry = new CreatureRegistry({ root: home, trusted: true, keeper: "" });
  return (await registry.read(creature.slug).catch(() => undefined))?.file.workshop;
}

function bareProjectSeat(slug: string): CreatureSeat {
  return {
    workshop: hostWorkshop,
    injection: () =>
      `This is a project thread for creature "${slug}". Work in the project's authorized tool scope.`,
  };
}

function unseatedProjectSeat(slug: string, workshop: string, why: string): CreatureSeat {
  const refused = async () => {
    throw new Error(
      `${slug}'s sealed workshop ${workshop} cannot take this project thread (${why}), and it never runs on this machine outside the workshop`,
    );
  };
  return {
    workshop,
    worksOnACopy: false,
    sealed: true,
    workshopTools: [],
    workshopTurns: { begin: refused, changed: async () => [], end: async () => undefined },
  };
}

function sealedProjectLine(slug: string, workshop: string, inside: string): string {
  return `This is a project thread for creature "${slug}". Your file and shell tools run inside your sealed workshop ${workshop}, where this project is shared in place at ${inside}: what you change there is the project itself. Its .git, .keywork and .stead stay read-only to you, and nothing else of this machine is shared.`;
}
