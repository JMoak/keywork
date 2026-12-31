import { z } from "zod";
import { type FeedSaid, feedLineLength } from "../feed/types.ts";
import type { KeeperAway } from "../notices/quiet.ts";
import {
  type Arrangement,
  type ArrangementShape,
  outsideAtOnce,
  paneCalled,
} from "../show/arrangement.ts";
import {
  lastingOf,
  lastingPattern,
  lastingWords,
  markOf,
  markSaidInput,
  settingFromInput,
  settingWhatInput,
  settingWhatOf,
  themeSaidInput,
  toneInput,
  toneSaidOf,
} from "../show/input.ts";
import { calledOf, quotedNameOf } from "../show/naming.ts";
import { noPlaceBook, type PlaceBook, placeCalled, placeSaid, samePlace } from "../show/places.ts";
import { Reading } from "../show/reading.ts";
import type { SceneShelf } from "../show/scenes.ts";
import { sameSeat, seatInput, seatWords, seatWrittenInput } from "../show/seat.ts";
import {
  type MachinePane,
  type Mood,
  machinePanes,
  ownTheme,
  type Rung,
  rungs,
  type Setting,
  type SettingAgent,
  type SettingSignal,
  type SettingWhat,
  type SteadPlace,
  settingKinds,
  settingPanes,
} from "../show/setting.ts";
import { overlapWords, type Stood, standingWords } from "../show/standing.ts";
import type { SetOut, SettingStore, ShowProposal, ShowRefusal } from "../show/store.ts";
import {
  appPanesWords,
  keeperChoseWords,
  ownThemeAgainWords,
  takesATheme,
  themedListedWords,
  themeRead,
  unhonouredWords,
  unservedThemeWords,
} from "../show/theme.ts";
import {
  mannerOf,
  moodsDescribed,
  moodWords,
  noSignal,
  paneWords,
  placeWords,
  type SignalSaid,
  shapeWords,
  signalWords,
  sizeWords,
  tonesDescribed,
  toneWords,
  weightWords,
} from "../show/vocabularies.ts";
import { listed, quoted, wordInput } from "../show/words.ts";
import type { Tool } from "../tools.ts";
import { awaySetOutWords, besideWhileAway } from "./away.ts";
import { defineTool } from "./define.ts";
import { noLineWords, readyWords, saidWords } from "./feed.ts";
import {
  keptSceneWords,
  machinePaneOfScene,
  missingWords,
  sceneNamed,
  sceneNameInput,
  setOutScene,
} from "./scenes.ts";
import type { TemperamentSeat } from "./temperament.ts";

export type ShowSettings = Pick<
  SettingStore,
  | "propose"
  | "canGrowFrom"
  | "takeBack"
  | "takeHeardBy"
  | "arrange"
  | "mark"
  | "signal"
  | "theme"
  | "themeHonoured"
  | "standingFor"
  | "reportNaming"
  | "behind"
  | "readyFor"
>;

export interface ShowTarget {
  creature: string | null;
  sessionId: string;
  away?: (() => KeeperAway | undefined) | undefined;
  agent?: SettingAgent | undefined;
  home?: SteadPlace | undefined;
  belongs?: ((what: SettingWhat) => Promise<SteadPlace | undefined>) | undefined;
  places?: PlaceBook | undefined;
  scenes?: SceneShelf | undefined;
  temperament?: (() => Promise<Mood | undefined>) | undefined;
  temperaments?: TemperamentSeat | undefined;
  fileExists?: ((ref: string) => Promise<boolean>) | undefined;
  say?: ((text: string) => Promise<FeedSaid | undefined>) | undefined;
  themes?: (() => Promise<readonly string[]>) | undefined;
  settings(): ShowSettings | undefined;
}

export const showToolName = "show";

export function showTool(target: ShowTarget): Tool {
  return defineTool({
    name: showToolName,
    description: `Set out something for the keeper, the person you work with, to see in their app: a file, a diff, a report, a thread, a chore, a link, a short markdown note, or one of the app's own panes by name (${settingPanes.join(", ")}). Reach for it when you have changed what the keeper asked about, or they ask to see something or be walked through it. It opens beside your conversation, or in a window of its own with where "outside"; seat picks its spot ("left-half", "top-right") and shape lays out several at once. keep names what this call sets out as a scene, so arrange with scene sets it out again. A terminal or a screen acts on the keeper's machine, so the keeper is asked every time, in a scene too. It rises from a place: your workshop, unless from names another (the porch, the storehouse, the mill, a project or folder you have worked in by name or path, another creature's workshop) or something of yours already out, which it grows from. Showing the same thing again changes it in place; a note with the same title is the same note. mark puts a word or two on it, with a tone; signal outlines it when your work waits on the keeper (needs-you) or something is broken (critical, with why). theme gives it another theme, such as twin; leave it out almost always, since the keeper chose their own theme and a window in another draws the eye. Every answer gives its id, for arrange and withdraw. say puts one short line about this work on the keeper's feed, alone or as the line for what you set out. Use it while the work is under way, when something happened that the keeper would want to know now while at other work: a milestone reached, a change of plan, something they should know before you finish. Leave it out for ordinary steps, because the feed is read at a glance and a line per step buries the ones that matter, and leave it out for the result, because when your turn ends the feed takes its line from how it ended: your reply, or what you delivered.`,
    schema: showArgs,
    alwaysAsks: (args) => machinePaneAsked(target, args) !== undefined,
    run: async (args) => {
      if (args.what === undefined)
        return args.say === undefined ? noLineWords : await lineWords(target, args.say);
      const settings = target.settings();
      const away = target.away?.();
      const theming = namesATheme(args) ? await themeAskedOf(target) : noThemeAsked();
      const shown =
        settings === undefined
          ? nothingShown(noKeeperSurface)
          : await setOutAsked(settings, target, { ...args, what: args.what }, away, theming);
      const line = args.say === undefined ? [] : [await lineWords(target, args.say)];
      const said = [shown.said, ...themeNotesOf(theming), ...line].join(" ");
      if (args.keep === undefined) return said;
      const out = shown.out.filter(({ state }) => state !== "ready");
      const kept =
        settings === undefined || out.length === 0
          ? nothingKept(args.keep)
          : await keptSceneWords(
              settings,
              target,
              { name: args.keep, panes: out.map(({ id }) => id), from: undefined },
              (said) => said,
            );
      return `${said} ${kept}`;
    },
  });
}

interface Shown {
  said: string;
  out: readonly Setting[];
}

async function lineWords(target: ShowTarget, text: string): Promise<string> {
  return saidWords(await target.say?.(text), text);
}

export async function servedThemes(target: Pick<ShowTarget, "themes">): Promise<readonly string[]> {
  return (await target.themes?.()) ?? [];
}

interface ThemeAsked {
  served: readonly string[];
  unknown: string[];
  panes: SettingWhat[];
}

function namesATheme({ what, theme }: ShowArgs): boolean {
  const things = what === undefined ? [] : Array.isArray(what) ? what : [what];
  return [theme, ...things.map((thing) => thing.theme)].some((said) => typeof said === "string");
}

async function themeAskedOf(target: ShowTarget): Promise<ThemeAsked> {
  return { served: await servedThemes(target), unknown: [], panes: [] };
}

function noThemeAsked(): ThemeAsked {
  return { served: [], unknown: [], panes: [] };
}

function themeOf(
  what: SettingWhat,
  thing: Thing,
  args: ShowArgs,
  asked: ThemeAsked,
): string | undefined {
  const said = thing.theme !== undefined ? thing.theme : args.theme;
  if (said === undefined) return undefined;
  const read = themeRead(said, asked.served);
  if (!takesATheme(what)) {
    if (!("theme" in read && read.theme === ownTheme)) asked.panes.push(what);
    return undefined;
  }
  if ("theme" in read) return read.theme;
  if (!asked.unknown.includes(read.unknown)) asked.unknown.push(read.unknown);
  return undefined;
}

function themeNotesOf({ unknown, served, panes }: ThemeAsked): string[] {
  return [
    ...(panes.length === 0 ? [] : [appPanesWords(panes)]),
    ...(unknown.length === 0 ? [] : [unservedThemeWords(unknown, served, "show")]),
  ];
}

async function setOutAsked(
  settings: ShowSettings,
  target: ShowTarget,
  args: ShowArgs & { what: NonNullable<ShowArgs["what"]> },
  away: KeeperAway | undefined,
  theming: ThemeAsked,
): Promise<Shown> {
  const temperament = target.temperament === undefined ? undefined : await target.temperament();
  const things = Array.isArray(args.what) ? args.what : [args.what];
  if (things.length > 1 && args.seat !== undefined) return nothingShown(oneSeatForSeveral);
  const reading = new Reading();
  const wanted = things.map((thing) =>
    proposalOf(target, args, thing, reading, { temperament, theming }),
  );
  const proposals = away === undefined ? wanted : wanted.map(besideWhileAway);
  const shapeSaid = reading.word("shape", shapeWords, args.shape);
  const shape = away === undefined ? shapeSaid : undefined;
  if (reading.problem !== undefined) return nothingShown(`Not set out: ${reading.problem}.`);
  if (shape !== undefined && proposals.some(({ where }) => where === "beside"))
    return nothingShown(shapeBeside);
  const { fileExists } = target;
  const missing =
    fileExists !== undefined && proposals.some(isAFile)
      ? await missingFilesAmong(fileExists, proposals)
      : [];
  const asked = proposals.filter((proposal) => !missing.includes(proposal));
  if (asked.length === 0) return nothingShown(`Not set out: ${noFileWords(missing)}`);
  if (settings.behind()) {
    const waiting = shape === undefined ? asked : asked.map(outsideTogether);
    const { done, stopped } = await setOutInTurn(settings, target, waiting);
    if (done.length === 0) return nothingShown(stopped ?? noKeeperSurface);
    const said = [
      readyWords(done),
      ...keeperThemeWords(done, waiting),
      ...filesLeftOutWords(missing),
      ...(stopped === undefined ? [] : [stopped]),
    ];
    return { said: said.join(" "), out: done.map(({ setting }) => setting) };
  }
  const [alone] = asked;
  if (proposals.length === 1 && alone !== undefined && shape === undefined) {
    const proposal = placesItself(target, alone)
      ? alone
      : await placedAsked(settings, target, alone);
    if (typeof proposal === "string") return nothingShown(proposal);
    const outcome = settings.propose(proposal);
    if ("refused" in outcome) return nothingShown(`Not set out: ${outcome.error}.`);
    const told = { moodSaid: args.mood, replaced: outcome.replaced !== undefined };
    const outside = await standingOutside(settings, target, outcome.setting, told);
    const first = onlyOnesOut(settings, target, [outcome.setting]);
    const said = sentenceOf(outcome, outside, {
      lasting: lastingSaid(args.until),
      first,
      signalSaid: things[0] === undefined ? undefined : signalAsked(things[0], args),
      timeAsked: args.until !== undefined,
      themeAsked: proposal.theme !== undefined,
      honoured: settings.themeHonoured(),
      placeNamed: proposal.place !== undefined && !samePlace(proposal.place, target.home),
      caller: target.creature,
      away,
    });
    return { said, out: [outcome.setting] };
  }
  const laidOut = shape === undefined ? asked : asked.map(outsideTogether);
  const { done, stopped } = await setOutInTurn(settings, target, laidOut);
  const leftOut = filesLeftOutWords(missing);
  if (done.length === 0) return nothingShown([stopped ?? noKeeperSurface, ...leftOut].join(" "));
  const arranged =
    shape === undefined ? undefined : arrangedTogether(settings, target, done, shape);
  const several = { done, stopped, asked: asked.length, arranged, themeAsks: laidOut };
  const said = [await severalWords(settings, target, several, { ...args, away }), ...leftOut].join(
    " ",
  );
  return { said, out: done.map(({ setting }) => setting) };
}

function keeperThemeWords(done: readonly SetOut[], asked: readonly ShowProposal[]): string[] {
  const held = done
    .filter(({ setting }, at) => setting.themeBy === "keeper" && asked[at]?.theme !== undefined)
    .map(({ setting }) => setting);
  return held.length === 0 ? [] : [keeperChoseWords(held)];
}

function severalThemeWords(
  done: readonly SetOut[],
  asked: readonly ShowProposal[],
  honoured: boolean,
): string[] {
  const themed = done.flatMap(({ setting }) => (setting.theme === undefined ? [] : [setting]));
  const ownAgain = done.flatMap(({ setting, replaced }) =>
    setting.theme === undefined && setting.themeBy === undefined && replaced?.theme !== undefined
      ? [setting]
      : [],
  );
  return [
    ...(themed.length === 0 ? [] : [themedListedWords(themed, honoured)]),
    ...(ownAgain.length === 0 ? [] : [ownThemeAgainWords(ownAgain)]),
    ...keeperThemeWords(done, asked),
  ];
}

function themedWords(
  { setting, replaced }: SetOut,
  { themeAsked, honoured }: Pick<Said, "themeAsked" | "honoured">,
): string[] {
  if (setting.themeBy === "keeper") return themeAsked ? [keeperChoseWords([setting])] : [];
  if (setting.theme === undefined)
    return replaced?.theme === undefined ? [] : ["It has the keeper's own theme again."];
  return [
    honoured ? `Its theme is ${setting.theme}.` : unhonouredWords("Its theme", setting.theme),
  ];
}

function nothingShown(said: string): Shown {
  return { said, out: [] };
}

function nothingKept(name: string): string {
  return `Not kept: nothing was set out, so no scene ${quoted(name)} was kept.`;
}

const signalInput = wordInput(signalWords).nullable();

const ownPlacing = {
  seat: seatWrittenInput.optional(),
  why: z.string().trim().min(1).max(200).optional(),
  weight: wordInput(weightWords).optional(),
  from: settingFromInput.nullable().optional(),
  mark: markSaidInput.optional(),
  tone: toneInput.optional(),
  signal: signalInput.optional(),
  theme: themeSaidInput.optional(),
};

const thingInput = z.object({ ...settingWhatInput.shape, ...ownPlacing }).strict();

const listedThingInput = z
  .object({
    kind: z.enum(settingKinds),
    ref: z.string().trim().min(1).max(2_000),
    title: z.string().trim().min(1).max(200).optional(),
    ...ownPlacing,
  })
  .strict();

type Thing = z.infer<typeof thingInput>;

const showArgs = z
  .strictObject(
    {
      what: z
        .union([thingInput, z.array(listedThingInput).min(1).max(outsideAtOnce)])
        .optional()
        .describe(
          "The thing to set out, or a list of up to twelve set out together. Each may carry its own seat, why, weight, from, mark, tone, signal and theme.",
        ),
      say: z
        .string()
        .trim()
        .min(1)
        .max(feedLineLength)
        .optional()
        .describe(
          `One short line for the keeper's feed, at most ${feedLineLength} characters, such as "Tests pass; moving on to the docs". Alone it says where this work stands; with what it is the line for those things. Give it while the work is under way, when something happened that the keeper would want to know now; not for every step, and not for the result, which the feed takes from your reply when your turn ends.`,
        ),
      why: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe("One sentence the keeper reads with it: why it matters now."),
      where: wordInput(placeWords)
        .optional()
        .describe("beside (the default) keeps it by your conversation; outside gives it a window."),
      seat: seatInput
        .optional()
        .describe(
          'Its spot outside, on a 12 by 12 grid: a name (full, left-half, right-half, top-half, bottom-half, left-third, middle-third, right-third, left-two-thirds, right-two-thirds, left-quarter, right-quarter, top-left, top-right, bottom-left, bottom-right, center, top-third, bottom-third), lines such as "columns 4 to 8, rows 0 to 6", or {x, y, w, h}. Leave it out and the app chooses.',
        ),
      shape: wordInput(shapeWords)
        .optional()
        .describe(
          "Lays out what this call sets out, in windows outside: grid, columns, rows, lead-and-cards, lead-and-stack, split or board.",
        ),
      weight: wordInput(weightWords)
        .optional()
        .describe("lead, support or aside: who gets the large spot. With from, lead drills in."),
      mood: wordInput(moodWords)
        .optional()
        .describe(
          `How it moves in, motion only: ${moodsDescribed}. Left out, it moves with the temperament you are in now, if you have one.`,
        ),
      mark: markSaidInput
        .optional()
        .describe(
          'A word or two on it while it is out, such as "draft" or "done", or {text, tone}. arrange changes it later.',
        ),
      tone: toneInput.optional().describe(`The mark's tone: ${tonesDescribed}.`),
      signal: signalInput
        .optional()
        .describe(
          "needs-you (amber) when your work waits on the keeper; critical (red) only when something is broken or about to be lost, with why; null lowers it. Use it rarely.",
        ),
      theme: themeSaidInput
        .optional()
        .describe(
          "Another theme for what this call sets out: twin, the light or dark counterpart of the theme it would otherwise have, or a theme's name. It applies to the things you set out (a file, a diff, a report, a thread, a chore, a link, a note), not the app's own panes, which keep the keeper's theme. Leave it out almost always: the keeper chose their own theme, and a window in another draws the eye, so it only means something while it is rare. Give it when one thing should read apart from what stands around it, such as a page to read closely among working windows, or a result that must not be mistaken for them. Prefer twin: twins are made as pairs, so it always sits well with the rest. It is how a thing looks, not how much it wants the keeper; signal says that, and the two can go together. Once the keeper has chosen a thing's theme, yours no longer changes it.",
        ),
      rung: z
        .enum(rungs)
        .optional()
        .describe(
          "Beside your conversation, how much attention it asks: lantern (least), card (the default), unfold or stage (most).",
        ),
      size: wordInput(sizeWords)
        .optional()
        .describe("card, readable or working: how large it first opens."),
      until: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .refine(namesWhenItGoes)
        .optional()
        .meta({ examples: ["seen", "rests", "10 minutes", "2026-11-08T10:00:00-06:00"] })
        .describe(
          'When it goes: seen (the default: it stays until the keeper puts it away), rests (when this conversation goes quiet), a time from now such as "10 minutes", or an ISO 8601 time.',
        ),
      from: settingFromInput
        .nullable()
        .optional()
        .describe(
          "Where it rises from: a place (your workshop, the porch, the storehouse, the mill, a project or folder you have worked in by name or path, another creature's workshop such as \"pip's workshop\"), or something of yours already out (by id or title), which it then grows from.",
        ),
      keep: sceneNameInput
        .optional()
        .describe(
          "A name to keep what this call sets out under, as a scene: each thing and where it stands. arrange with scene sets it out again. Keeping a name you already keep replaces it; you keep up to twelve.",
        ),
    },
    {
      error: (issue) =>
        issue.code === "unrecognized_keys" ? sceneWordsAside(issue.keys) : undefined,
    },
  )
  .refine(({ what, say }) => what !== undefined || say !== undefined, {
    message: "give what to set out, say for one short line on his feed, or both",
  });

type ShowArgs = z.infer<typeof showArgs>;

const sceneWords = ["scene", "forget"];

function sceneWordsAside(keys: readonly string[]): string | undefined {
  const said = keys.find((key) => sceneWords.includes(key));
  if (said === undefined) return undefined;
  return `Not set out: show takes no ${said}. A kept scene is set out again and let go with arrange: scene sets it out, and forget lets it go. show with keep keeps what it sets out as a scene.`;
}

const isoWithOffset = z.iso.datetime({ offset: true });

function namesWhenItGoes(said: string): boolean {
  if (said === "seen" || said === "rests" || lastingPattern.test(said)) return true;
  return isoWithOffset.safeParse(said).success;
}

const noKeeperSurface =
  "Not set out: no keeper surface takes settings here; tell the keeper in words instead.";

const oneSeatForSeveral =
  "Not set out: seat names one place, and you are setting out several things; give each thing its own seat inside what, or leave seats out and the console lays them out.";

const shapeBeside =
  "Not set out: a shape lays things out in windows outside, so it cannot go with where beside; leave one of them out.";

function isAFile({ what }: ShowProposal): boolean {
  return what.kind === "file";
}

async function missingFilesAmong(
  fileExists: (ref: string) => Promise<boolean>,
  proposals: readonly ShowProposal[],
): Promise<ShowProposal[]> {
  const gone = await Promise.all(
    proposals.map(async (proposal) => isAFile(proposal) && !(await fileExists(proposal.what.ref))),
  );
  return proposals.filter((_, at) => gone[at]);
}

function noFileWords(missing: readonly ShowProposal[]): string {
  const refs = listed(
    missing.map(({ what }) => quoted(what.ref)),
    "and",
  );
  return missing.length === 1
    ? `there is no file at ${refs}, so nothing was set out for it.`
    : `there are no files at ${refs}, so nothing was set out for them.`;
}

function filesLeftOutWords(missing: readonly ShowProposal[]): string[] {
  if (missing.length === 0) return [];
  const words = noFileWords(missing);
  return [`${words.charAt(0).toUpperCase()}${words.slice(1)}`];
}

export function machinePaneAsked(
  target: Pick<ShowTarget, "creature" | "scenes">,
  args: unknown,
): MachinePane | undefined {
  return machinePaneIn(args) ?? machinePaneOfScene(target, recordOf(args).scene);
}

export async function sceneSetOutWords(
  settings: ShowSettings,
  target: ShowTarget,
  moodSaid: string | undefined,
  name: string,
  temperament: Mood | undefined,
): Promise<string> {
  const reading = new Reading();
  const mood = reading.word("mood", moodWords, moodSaid) ?? temperament;
  if (reading.problem !== undefined) return `Not set out: ${reading.problem}.`;
  const scene = sceneNamed(target, name);
  if (typeof scene === "string") return `Not set out: ${scene}.`;
  const { creature } = scene;
  const seat = {
    creature,
    sessionId: target.sessionId,
    ...(target.agent !== undefined && { agent: target.agent }),
    ...(target.home !== undefined && { home: target.home }),
  };
  const stillThere = ({ what }: { what: SettingWhat }) =>
    target.scenes?.stillThere(what) ?? Promise.resolve(true);
  const away = target.away?.();
  const proposing: Pick<ShowSettings, "propose"> =
    away === undefined
      ? settings
      : { propose: (proposal) => settings.propose(besideWhileAway(proposal)) };
  const { done, missing, stopped } = await setOutScene(proposing, seat, scene, stillThere, mood);
  const gone = missingWords(missing);
  if (done.length === 0)
    return [
      stopped ?? `Not set out: nothing in ${quoted(scene.name)} is still there.`,
      ...gone,
    ].join(" ");
  if (settings.behind())
    return [readyWords(done), ...(stopped === undefined ? [] : [stopped]), ...gone].join(" ");
  const lead = `Set out the scene ${quoted(scene.name)}, ${done.length} of ${scene.things.length}`;
  const words = await severalWords(
    settings,
    target,
    {
      done,
      stopped,
      asked: scene.things.length - missing.length,
      arranged: undefined,
      themeAsks: [],
    },
    { mood: moodSaid, until: undefined, away },
    lead,
  );
  return [words, ...gone].join(" ");
}

export function machinePaneIn(args: unknown): MachinePane | undefined {
  const what = recordOf(args).what;
  const things = Array.isArray(what) ? what : [what];
  for (const thing of things) {
    const { kind, ref } = recordOf(thing);
    if (kind !== "pane" || typeof ref !== "string") continue;
    const pane = paneWords.understood(ref);
    const machine = machinePanes.find((named) => named === pane);
    if (machine !== undefined) return machine;
  }
  return undefined;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

interface TurnOut {
  done: SetOut[];
  stopped: string | undefined;
}

async function setOutInTurn(
  settings: ShowSettings,
  target: ShowTarget,
  asked: readonly ShowProposal[],
): Promise<TurnOut> {
  const done: SetOut[] = [];
  for (const ask of asked) {
    const proposal = placesItself(target, ask) ? ask : await placedAsked(settings, target, ask);
    if (typeof proposal === "string") return { done, stopped: proposal };
    const outcome = settings.propose(proposal);
    if ("refused" in outcome) return { done, stopped: `Not set out: ${outcome.error}.` };
    done.push(outcome);
  }
  return { done, stopped: undefined };
}

function placesItself(target: ShowTarget, ask: ShowProposal): boolean {
  return ask.from === null && target.belongs === undefined;
}

async function placedAsked(
  settings: ShowSettings,
  target: ShowTarget,
  ask: ShowProposal,
): Promise<ShowProposal | string> {
  if (ask.from !== null) return arisingOf(settings, target, ask, ask.from);
  const belongs = await target.belongs?.(ask.what);
  return belongs === undefined ? ask : { ...ask, belongs };
}

async function arisingOf(
  settings: ShowSettings,
  target: ShowTarget,
  ask: ShowProposal,
  said: string,
): Promise<ShowProposal | string> {
  const from = namedFrom(settings, target, said);
  if (await settings.canGrowFrom(target, from)) return { ...ask, from };
  const reading = await placeCalled(said, target.creature, target.places ?? noPlaceBook);
  if ("place" in reading) return { ...ask, from: null, place: reading.place };
  return `Not set out: from names a place, something of yours that is out or a thread of yours, and ${reading.unknown}.`;
}

function namedFrom(settings: ShowSettings, target: ShowTarget, from: string): string {
  const mine = settings
    .standingFor(target, "another")
    .out.filter(({ setting }) => setting.origin === "creature")
    .map(({ setting, where }) => ({ setting, outside: where === "outside" }));
  return paneCalled(from, mine) ?? from;
}

function outsideTogether(proposal: ShowProposal): ShowProposal {
  return { ...proposal, where: "outside" };
}

function arrangedTogether(
  settings: ShowSettings,
  target: ShowTarget,
  done: readonly SetOut[],
  shape: ArrangementShape,
): Arrangement | ShowRefusal {
  const panes = done.map(({ setting }) => setting.id);
  const lead = done.find(({ setting }) => setting.weight === "lead")?.setting.id;
  return settings.arrange(target, { panes, shape, lead, mood: done[0]?.setting.mood });
}

// A pane is named in the keeper's words, and kept under the one name the console knows it by.
function whatOf(thing: Thing, reading: Reading): SettingWhat {
  const what = settingWhatOf(thing);
  if (what.kind !== "pane") return what;
  const pane = reading.word("pane", paneWords, what.ref);
  return pane === undefined ? what : { ...what, ref: pane };
}

interface Disposition {
  temperament: Mood | undefined;
  theming: ThemeAsked;
}

function proposalOf(
  target: ShowTarget,
  args: ShowArgs,
  thing: Thing,
  reading: Reading,
  { temperament, theming }: Disposition,
): ShowProposal {
  const lasting = untilOf(args.until);
  const markSaid = thing.mark ?? args.mark;
  const mark = markOf(markSaid);
  const toneSaid = thing.tone ?? toneSaidOf(thing.mark) ?? args.tone ?? toneSaidOf(args.mark);
  const markTone = reading.word("tone", toneWords, toneSaid);
  const signal = reading.word("signal", signalWords, signalAsked(thing, args));
  const what = whatOf(thing, reading);
  const theme = themeOf(what, thing, args, theming);
  return {
    creature: target.creature,
    sessionId: target.sessionId,
    what,
    rung: args.rung ?? "card",
    size: reading.word("size", sizeWords, args.size),
    where: reading.word("where", placeWords, args.where),
    seat: reading.seat(thing.seat ?? args.seat),
    weight: reading.word("weight", weightWords, thing.weight ?? args.weight),
    mood: reading.word("mood", moodWords, args.mood) ?? temperament,
    why: thing.why ?? args.why ?? "",
    ...lasting,
    from: thing.from ?? args.from ?? null,
    origin: "creature",
    keeps: {
      rung: args.rung === undefined,
      why: (thing.why ?? args.why) === undefined,
      until: args.until === undefined,
    },
    ...(mark !== undefined && { mark }),
    ...(markTone !== undefined && { markTone }),
    ...(signal !== undefined && { signal }),
    ...(theme !== undefined && { theme }),
    ...(target.agent !== undefined && { agent: target.agent }),
    ...(target.home !== undefined && { home: target.home }),
  };
}

function signalAsked(thing: Thing, args: ShowArgs): string | undefined {
  const asked = thing.signal !== undefined ? thing.signal : args.signal;
  return asked === null ? noSignal : asked;
}

function untilOf(said: string | undefined): Pick<ShowProposal, "until" | "lastsMs"> {
  if (said === undefined) return { until: "seen" };
  const lastsMs = lastingOf(said);
  return lastsMs === undefined ? { until: said } : { until: "seen", lastsMs };
}

function lastingSaid(said: string | undefined): string | undefined {
  const lastsMs = said === undefined ? undefined : lastingOf(said);
  return lastsMs === undefined ? undefined : lastingWords(lastsMs);
}

interface StandingOutside {
  arrived: string;
  others: string | undefined;
}

interface Told {
  moodSaid: string | undefined;
  replaced: boolean;
}

function onlyOnesOut(
  settings: ShowSettings,
  target: ShowTarget,
  mine: readonly Setting[],
): boolean {
  const { agent } = target;
  if (agent === undefined) return false;
  const ids = new Set(mine.map(({ id }) => id));
  return !settings
    .standingFor(target, "another")
    .out.some(
      ({ setting }) =>
        !ids.has(setting.id) && setting.agent !== undefined && setting.agent.name === agent.name,
    );
}

async function standingOutside(
  settings: ShowSettings,
  target: ShowTarget,
  setting: Setting,
  told: Told,
): Promise<StandingOutside | undefined> {
  if (setting.where !== "outside") return undefined;
  const report = await settings.reportNaming(({ placements }) =>
    placements.some(({ id }) => id === setting.id),
  );
  const mine = settings
    .standingFor(target)
    .out.filter(({ setting: { origin } }) => origin === "creature");
  const stood = mine.find((candidate) => candidate.setting.id === setting.id);
  const others = mine.filter((candidate) => candidate !== stood);
  const besideIt = others.filter(({ where, by }) => where === "outside" && by === "console").length;
  const overlap = overlapWords(mine);
  const standing = othersWords(others);
  return {
    arrived:
      stood === undefined || report === undefined
        ? askedWords(setting)
        : arrivedWords(stood, besideIt, told),
    others: overlap === undefined ? standing : [standing, overlap].filter(Boolean).join(" "),
  };
}

const mostOthersNamed = 12;

function othersWords(others: readonly Stood[]): string | undefined {
  const outside = others.filter(({ where }) => where === "outside");
  if (outside.length <= mostOthersNamed) return standingWords(others, "Your other windows");
  const elsewhere = standingWords(
    others.filter(({ where }) => where !== "outside"),
    "Your other windows",
  );
  const counted = `You have ${outside.length} other windows outside; shown tells where each stands.`;
  return elsewhere === undefined ? counted : `${counted} ${elsewhere}`;
}

function askedWords({ seat }: Setting): string {
  return seat === undefined
    ? "Set out outside in a window of its own; the console chooses its seat and has not said where yet, so shown will tell."
    : `Set out outside in a window of its own, asked for ${seatWords(seat)}; the console has not said where it stands yet, so shown will tell.`;
}

function arrivedWords(
  { setting, where, seat, note }: Stood,
  besideIt: number,
  { moodSaid, replaced }: Told,
): string {
  const because = note === undefined ? "" : ` The console says: ${sentenceEnded(note)}`;
  if (replaced && where === "outside" && seat !== undefined)
    return `${replacedInPlace} It keeps its window, in ${seatWords(seat)}.`;
  if (where === "inside")
    return `Set out, and the console is keeping it inside the console.${because}`;
  if (where === "beside")
    return `Set out, but not outside: it is a pane beside the conversation.${because} Name it in arrange with a shape and the console re-lays your windows to make room for it, or show it again once there is room.`;
  const mannered =
    setting.mood === undefined ? "" : ` It arrived ${mannerOf(setting.mood, moodSaid)}.`;
  const drilled =
    setting.from !== null && setting.weight === "lead"
      ? " It drilled in: it takes the large seat and what it grew from steps aside. Withdrawing it steps back out, and arrange with what it grew from as lead steps back out and keeps it."
      : "";
  const arrived = `${drilled}${mannered}`;
  if (seat === undefined) return `Set out outside in a window of its own.${arrived}`;
  const asked = setting.seat;
  if (asked === undefined && besideIt > 0 && drilled === "")
    return `Set out outside in a window of its own, in ${seatWords(seat)} for now: the console re-lays the windows it seats as more arrive.${arrived}`;
  const corrected =
    asked === undefined || sameSeat(asked, seat)
      ? ""
      : ` You asked for ${seatWords(asked)}, and the console corrected it.`;
  return `Set out outside in a window of its own, in ${seatWords(seat)}.${corrected}${arrived}`;
}

function sentenceEnded(words: string): string {
  return /[.!?]$/.test(words) ? words : `${words}.`;
}

const replacedInPlace = "Replaced in place: what you set out for this before now reads as this.";

interface Said {
  lasting: string | undefined;
  first: boolean;
  signalSaid: string | undefined;
  timeAsked: boolean;
  themeAsked: boolean;
  honoured: boolean;
  placeNamed: boolean;
  caller: string | null;
  away: KeeperAway | undefined;
}

function sentenceOf(
  { setting, replaced }: SetOut,
  outside: StandingOutside | undefined,
  said: Said,
): string {
  const { lasting, first, signalSaid, timeAsked, placeNamed, caller, away } = said;
  const saidAlready = outside?.arrived.startsWith(replacedInPlace) === true;
  const arrived = away === undefined ? placedAs[setting.rung] : awaySetOutWords(away, 1);
  const beside = outside === undefined && away === undefined;
  return [
    outside?.arrived ?? arrived,
    ...(placeNamed ? [`It rises from ${placeSaid(setting.place, caller)}.`] : []),
    goesWhen(setting.until, lasting),
    ...(replaced === undefined || saidAlready
      ? []
      : ["It replaces what you set out for this before."]),
    ...markedWords([setting]),
    ...signalledWords(setting, replaced, { said: signalSaid, timeAsked }),
    ...themedWords({ setting, replaced }, said),
    ...(first ? squareWords(setting) : []),
    `To set out what grows from it, name ${setting.id} as from.`,
    ...(beside && setting.size !== undefined
      ? [`Recorded rung ${setting.rung} and opening size ${setting.size} beside the conversation.`]
      : []),
    ...(outside?.others === undefined ? [] : [outside.others]),
  ].join(" ");
}

function markedWords(settings: readonly Setting[]): string[] {
  const marked = settings.filter(({ mark }) => mark !== undefined);
  const [only] = settings;
  if (marked.length === 0) return [];
  if (settings.length === 1 && only !== undefined)
    return [`The keeper reads ${JSON.stringify(only.mark)}${toneOf(only)} on it.`];
  const each = marked.map(
    (setting) =>
      `${JSON.stringify(setting.what.title ?? setting.what.ref)} as ${JSON.stringify(setting.mark)}${toneOf(setting)}`,
  );
  return [`Marked: ${each.join("; ")}.`];
}

function toneOf({ markTone }: Setting): string {
  return markTone === undefined ? "" : `, in ${markTone}`;
}

interface SignalTold {
  said: string | undefined;
  timeAsked: boolean;
}

function signalledWords(
  { signal }: Setting,
  replaced: Setting | undefined,
  { said, timeAsked }: SignalTold,
): string[] {
  if (signal === undefined)
    return replaced?.signal === undefined
      ? []
      : ["Its signal is lowered: the keeper no longer sees it outlined."];
  const held = signal === "critical" && timeAsked ? [criticalOutlastsTime] : [];
  return [`${signalOutlines[signal]}${nearestSignal(signal, said)}`, ...held];
}

const signalOutlines: Readonly<Record<SettingSignal, string>> = {
  "needs-you":
    "The keeper sees it outlined in amber, as needing them, until they answer it or you lower it with arrange and signal null.",
  critical:
    "It is critical: the keeper sees it outlined in red with your reason, and it is the one critical you may hold; only you or the keeper lower it.",
};

const criticalOutlastsTime = "Critical holds it out until then, past the time you gave.";

function nearestSignal(signal: SignalSaid, said: string | undefined): string {
  return said === undefined || sameWords(said, signal)
    ? ""
    : ` It reads ${signal}, the nearest signal to ${quoted(said.trim().toLowerCase())}.`;
}

function sameWords(said: string, word: string): boolean {
  const plainly = (words: string) =>
    words
      .toLowerCase()
      .replace(/[^a-z]+/g, " ")
      .trim();
  return plainly(said) === plainly(word);
}

function severalSignalledWords(settings: readonly Setting[]): string[] {
  const signalled = settings.filter(({ signal }) => signal !== undefined);
  if (signalled.length === 0) return [];
  const each = signalled.map(({ what, signal }) => `${quotedNameOf(what)} as ${signal}`);
  return [`Signalled: ${each.join("; ")}.`];
}

function squareWords({ agent }: Setting): string[] {
  if (agent?.color === undefined) return [];
  const whose = agent.name === undefined ? "an agent's" : `${agent.name}'s`;
  return [`The keeper sees it marked with a ${agent.color} square as ${whose}.`];
}

const placedAs: Readonly<Record<Rung, string>> = {
  lantern: "Set out as a lantern; the keeper looks when ready.",
  card: "Set out as a pane beside the conversation; the app decides whether it unfolds.",
  unfold: "Set out to unfold; the app decides whether it unfolds or stays a small pane.",
  stage:
    "Set out for the stage; only the keeper or one of their rules stages it, so the app decides how it shows.",
};

function goesWhen(until: string, lasting?: string): string {
  if (until === "seen") return "It stays until the keeper has seen it.";
  if (until === "rests") return "It goes when this thread rests.";
  return lasting === undefined ? `It goes at ${until}.` : `It goes in ${lasting}, at ${until}.`;
}

interface Several {
  done: readonly SetOut[];
  stopped: string | undefined;
  asked: number;
  arranged: Arrangement | ShowRefusal | undefined;
  themeAsks: readonly ShowProposal[];
}

async function severalWords(
  settings: ShowSettings,
  target: ShowTarget,
  { done, stopped, asked, arranged, themeAsks }: Several,
  args: Pick<ShowArgs, "mood" | "until"> & { away: KeeperAway | undefined },
  lead?: string,
): Promise<string> {
  const mine = done.map(({ setting }) => setting);
  const ids = new Set(mine.map(({ id }) => id));
  const outside = mine.filter(({ where }) => where === "outside").map(({ id }) => id);
  if (arranged !== undefined && !("refused" in arranged))
    await settings.reportNaming((heard) => heard.arrangement?.id === arranged.id);
  else if (outside.length > 0)
    await settings.reportNaming(({ placements }) =>
      outside.every((id) => placements.some((placed) => placed.id === id)),
    );
  const out = settings
    .standingFor(target)
    .out.filter(({ setting: { origin } }) => origin === "creature");
  const stood = mine.flatMap(({ id }) => out.find(({ setting }) => setting.id === id) ?? []);
  const others = out.filter(({ setting }) => !ids.has(setting.id));
  const [first] = mine;
  const replaced = done.filter((one) => one.replaced !== undefined).length;
  const mannered =
    first?.mood === undefined || outside.length === 0
      ? []
      : [`They arrived ${mannerOf(first.mood, args.mood)}.`];
  const unfoldsBeside = args.away === undefined && stood.some(({ where }) => where === "beside");
  return [
    ...(args.away === undefined ? [] : [awaySetOutWords(args.away, mine.length)]),
    `${lead ?? `Set out ${mine.length}`}: ${stood.map(placedWords).join("; ")}.`,
    ...(unfoldsBeside ? [besideUnfolds] : []),
    ...laidOutWords(arranged),
    ...mannered,
    theyGoWhen(first?.until ?? "seen", lastingSaid(args.until)),
    ...(replaced === 0 ? [] : [`${replaced} of them replaced what you set out before.`]),
    ...markedWords(mine),
    ...severalSignalledWords(mine),
    ...severalThemeWords(done, themeAsks, settings.themeHonoured()),
    ...(first === undefined || !onlyOnesOut(settings, target, mine) ? [] : squareWords(first)).map(
      (words) => words.replace("sees it marked", "sees each marked"),
    ),
    "Name any of them by its title or its id in from, arrange or withdraw.",
    ...(stopped === undefined ? [] : [notAllWords(stopped, asked - mine.length)]),
    ...[othersWords(others), overlapWords(out)].flatMap((words) => words ?? []),
  ].join(" ");
}

function placedWords({ setting, where, seat, by, note }: Stood): string {
  const called = calledOf(setting);
  if (where === "inside") return `${called} inside the console`;
  if (where === "beside") {
    const because = note === undefined || by === undefined ? "" : ` (${note})`;
    return `${called} as a pane beside the conversation${because}`;
  }
  if (by === undefined || seat === undefined) return `${called} outside, its seat not yet reported`;
  return `${called} in ${seatWords(seat)}`;
}

const besideUnfolds = "The app decides whether each pane beside the conversation unfolds.";

function laidOutWords(arranged: Arrangement | ShowRefusal | undefined): string[] {
  if (arranged === undefined) return [];
  if ("refused" in arranged) return [`They were not laid out together: ${arranged.error}.`];
  return [`Laid out together as ${arranged.shape ?? "the console chose"}.`];
}

function theyGoWhen(until: string, lasting: string | undefined): string {
  if (until === "seen") return "They stay until the keeper has seen them.";
  if (until === "rests") return "They go when this thread rests.";
  return lasting === undefined ? `They go at ${until}.` : `They go in ${lasting}, at ${until}.`;
}

function notAllWords(stopped: string, left: number): string {
  const rest = left === 1 ? "The next thing was not set out" : `The other ${left} were not set out`;
  return `${rest}: ${stopped.replace(/^Not set out: /, "")}`;
}
