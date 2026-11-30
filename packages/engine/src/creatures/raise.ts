import type { SubstrateKind } from "../workshop/substrate.ts";
import { isRefused, type Refused, type Workshops } from "../workshop/workshops.ts";
import type { CreatureSummary, CreaturesPort } from "./host.ts";
import { type CreatureDraft, slugOf } from "./registry.ts";

export type CreatureWorkshops = Pick<Workshops, "create" | "start" | "remove">;

export type MovingWorkshops = CreatureWorkshops & Pick<Workshops, "list" | "specOf">;

export async function raiseCreature(
  creatures: Pick<CreaturesPort, "list" | "create">,
  workshops: CreatureWorkshops,
  draft: CreatureDraft,
  substrate: SubstrateKind,
): Promise<CreatureSummary | Refused> {
  const slug = slugOf(draft.name);
  if ((await creatures.list()).some((creature) => creature.slug === slug)) {
    return { refused: "conflict", error: `a creature named ${slug} already exists` };
  }
  const workshop = await workshops.create({ creature: slug, substrate }, undefined, "start");
  if (isRefused(workshop)) return workshop;
  const creature = await writtenOrUnraised(creatures, workshops, draft, workshop.id);
  await workshops.start(workshop.id);
  return creature;
}

export async function moveCreature(
  creatures: Pick<CreaturesPort, "read" | "moveWorkshop">,
  workshops: MovingWorkshops,
  slug: string,
  substrate: SubstrateKind,
  keepOld: boolean,
): Promise<CreatureSummary | Refused> {
  const creature = await creatures.read(slug);
  if (creature === undefined || creatures.moveWorkshop === undefined) {
    return { refused: "missing", error: `no creature here is called ${slug}` };
  }
  const old = (await workshops.list()).find((workshop) => workshop.id === creature.workshop);
  if ((old?.substrate ?? "host") === substrate) {
    return {
      refused: "conflict",
      error: `${slug} already works in a ${substrate} workshop`,
      code: "workshop-held",
      workshop: creature.workshop,
    };
  }
  const busy = creature.threads.filter((thread) => busyStates.has(thread.state));
  if (busy.length > 0) {
    return {
      refused: "conflict",
      error: `${slug} is in the middle of something (${busy.map((thread) => `${thread.title}: ${thread.state}`).join(", ")}); move its workshop once its turn ends and nothing waits on the keeper`,
      code: "busy",
    };
  }
  const kept = old === undefined ? undefined : await workshops.specOf(old.id);
  const { template: _template, ...carried } = kept ?? {};
  const raised = await workshops.create(
    { ...carried, creature: slug, substrate },
    old?.id,
    "start",
  );
  if (isRefused(raised)) return raised;
  const moved = await creatures.moveWorkshop(slug, raised.id).catch(async (cause: unknown) => {
    await workshops.remove(raised.id, false);
    throw cause;
  });
  if (moved === undefined) {
    await workshops.remove(raised.id, false);
    return { refused: "missing", error: `no creature here is called ${slug}` };
  }
  await workshops.start(raised.id);
  if (old !== undefined) await workshops.remove(old.id, keepOld);
  return moved;
}

const busyStates = new Set(["working", "waiting"]);

async function writtenOrUnraised(
  creatures: Pick<CreaturesPort, "create">,
  workshops: CreatureWorkshops,
  draft: CreatureDraft,
  workshop: string,
): Promise<CreatureSummary> {
  try {
    return await creatures.create({ ...draft, workshop });
  } catch (cause) {
    await workshops.remove(workshop, false);
    throw cause;
  }
}
