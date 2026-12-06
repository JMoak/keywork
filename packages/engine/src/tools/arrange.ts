import { z } from "zod";
import type { ToolFact } from "../messages.ts";
import type { KeeperAway } from "../notices/quiet.ts";
import {
  type Arrangement,
  type ArrangementAsk,
  laysOut,
  type OwnPane,
  onlyGestures,
  outsideAtOnce,
  type PaneGesture,
  paneCalled,
  type SeatedPane,
  sharedNameWords,
} from "../show/arrangement.ts";
import { type MarkSaid, markOf, markSaidInput, themeSaidInput, toneSaidOf } from "../show/input.ts";
import { quotedNameOf, saidOnOneLine } from "../show/naming.ts";
import type { PlacementsReport } from "../show/placements.ts";
import { Reading } from "../show/reading.ts";
import { seatWrittenInput } from "../show/seat.ts";
import {
  type Mood,
  ownTheme,
  type Setting,
  type SettingSignal,
  type SettingWhat,
} from "../show/setting.ts";
import { overlapWords, standingWords } from "../show/standing.ts";
import type { Marking, Signalled, Signalling } from "../show/store.ts";
import {
  appPanesWords,
  keeperChoseWords,
  type ThemeAsk,
  type Themed,
  takesATheme,
  themeRead,
  unhonouredWords,
  unservedThemeWords,
} from "../show/theme.ts";
import {
  gesturesDescribed,
  gestureWords,
  mannerOf,
  moodWords,
  noSignal,
  reachWords,
  relationWords,
  restWords,
  shapeWords,
  sideWords,
  signalWords,
  tonesDescribed,
  toneWords,
} from "../show/vocabularies.ts";
import { quoted, wordInput } from "../show/words.ts";
import type { Tool } from "../tools.ts";
import { awayArrangeWords, behindArrangeWords } from "./away.ts";
import { defineTool } from "./define.ts";
import { forgottenWords, keptSceneWords, machinePaneOfScene, sceneNameInput } from "./scenes.ts";
import { type ShowSettings, type ShowTarget, sceneSetOutWords, servedThemes } from "./show.ts";
import { temperamentAlone, temperamentTakenWords } from "./temperament.ts";

export const arrangeToolName = "arrange";

export function arrangeTool(target: ShowTarget, told?: (fact: ToolFact) => void): Tool {
  return defineTool({
    name: arrangeToolName,
    description:
      'Lay out your windows outside, at any sizes in any combination. Give a shape (grid, columns, rows, lead-and-cards, lead-and-stack, split, board), how the things relate (sequence, alternatives, tasks, notes), or a spot for each, {seats: {"<id or title>": "left-two-thirds"}}; with none of them the app chooses. lead names the one that gets the large spot and side where it stands. panes picks which things: all your windows outside when left out, and "all" also brings out what sits beside your conversation. {back: true} undoes your last arrangement. mark changes the word on a window, {mark: {"<id>": "done"}} or {mark: {"<id>": {text: "done", tone: "good"}}}, signal raises or lowers its outline, and theme, rarely, gives it another theme or the keeper\'s own again; each can go alone. gesture asks for one small move on a window, {gesture: {"<id or title>": "nod"}}, alone or with an arrangement; the app already makes these moves when you mark a window (a good mark nods, a bad one shakes), raise needs-you (it breathes) or show something again (it nudges), so name one only for a moment none of those covers. {keep: "<name>"} keeps what you have out, and where each thing stands, as a scene by that name (up to twelve); {scene: "<name>"} sets a kept scene out again, and {forget: "<name>"} lets one go. {temperament: "<word>"} takes on another of your temperaments until you settle back. It moves only the app\'s own windows, never takes focus, and leaves alone what the keeper placed. The answer says where everything now stands.',
    schema: arrangeArgs,
    alwaysAsks: (args) => machinePaneOfScene(target, recordOf(args).scene) !== undefined,
    run: async (args) => {
      const { temperament: temperamentSaid, ...rest } = args;
      if (temperamentSaid !== undefined)
        return Object.values(rest).some((given) => given !== undefined)
          ? temperamentAlone
          : temperamentTakenWords(target.temperaments, temperamentSaid, told);
      const settings = target.settings();
      if (settings === undefined) return noKeeperSurface;
      const temperament = target.temperament === undefined ? undefined : await target.temperament();
      const scenes = sceneWork(settings, target, args, temperament);
      if (scenes !== undefined) return scenes;
      const reading = new Reading();
      const ask = askOf(args, reading, temperament);
      if (reading.problem !== undefined) return `Not arranged: ${reading.problem}.`;
      const marks = marksOf(args.mark, settings, target, reading);
      if (reading.problem !== undefined) return `Not arranged: ${reading.problem}.`;
      if (typeof marks === "string") return `Not arranged: ${marks}.`;
      const signals = signalsOf(args.signal, settings, target, reading);
      if (reading.problem !== undefined) return `Not arranged: ${reading.problem}.`;
      if (typeof signals === "string") return `Not arranged: ${signals}.`;
      const gestures = gesturesOf(args.gesture, settings, target, reading);
      if (reading.problem !== undefined) return `Not arranged: ${reading.problem}.`;
      if (typeof gestures === "string") return `Not arranged: ${gestures}.`;
      const themes =
        args.theme === undefined ? noThemes : await themesOf(args.theme, settings, target);
      if (typeof themes === "string") return `Not arranged: ${themes}.`;
      if (args.why !== undefined && !signals.some(({ signal }) => signal !== undefined))
        return whyWithoutASignal;
      const asked = { marks, signals, why: args.why, themes };
      if (looksAsked(asked) && onlyMarks(args)) return markedOnly(settings, target, asked);
      const away = target.away?.();
      if (away !== undefined) return heldWhileAway(settings, target, away, asked);
      if (settings.behind() && laysOut(ask))
        return heldWhileBehind(settings, target, asked, ask.mood, gestures);
      const arrangement = settings.arrange(target, { ...ask, gestures });
      if ("refused" in arrangement) return `Not arranged: ${arrangement.error}.`;
      const marked = marks.length === 0 ? [] : settings.mark(target, marks, false);
      const marking = "refused" in marked || marked.length === 0 ? [] : [markedWords(marked)];
      const signalling = signalledAlongside(settings, target, signals, args.why);
      const theming = themedAlongside(settings, target, themes);
      const alone = onlyGestures(arrangement);
      const moving = gestures.length === 0 ? [] : [gesturedWords(gestures, alone)];
      const alongside = [...marking, ...signalling, ...theming, ...moving];
      if (alone) return alongside.join(" ");
      const report = await settings.reportNaming(
        (heard) => heard.arrangement?.id === arrangement.id,
      );
      if (report === undefined) return [askedWords(arrangement), ...alongside].join(" ");
      const how = { back: ask.back === true, moodSaid: args.mood };
      const arranged = arrangedWords(arrangement, report, nowStanding(settings, target), how);
      return [arranged, ...alongside].join(" ");
    },
  });
}

const paneInput = z.string().trim().min(1).max(2_000);

const signalInput = wordInput(signalWords).nullable();

const arrangeArgs = z
  .object({
    panes: z
      .union([z.array(paneInput).min(1).max(outsideAtOnce), paneInput])
      .optional()
      .describe(
        'Which things to arrange, in the order they should read: each by its id, or by the ref or title you showed it with. Leave it out for everything you have outside, or say "all" for everything you have out, beside the conversation too.',
      ),
    shape: wordInput(shapeWords)
      .optional()
      .describe(
        "A layout by name: grid (equal seats), columns (tall, side by side), rows (wide, stacked), lead-and-cards (one large, the rest as cards around it), lead-and-stack (one large beside a column of the rest), split (two large side by side, the rest as cards beneath) or board (columns of cards, for tasks).",
      ),
    relation: wordInput(relationWords)
      .optional()
      .describe(
        "How the things relate, leaving the layout to the console: sequence, alternatives, tasks or notes.",
      ),
    seats: z
      .union([
        z
          .array(z.object({ id: paneInput, seat: seatWrittenInput }).strict())
          .min(1)
          .max(outsideAtOnce),
        z.record(paneInput, seatWrittenInput),
      ])
      .optional()
      .describe(
        'A seat for each pane you place, as {"<id or title>": seat} or [{id, seat}], with seats written as in show: a named seat, lattice lines, or {x, y, w, h}.',
      ),
    lead: paneInput.optional().describe("The pane that should have the large seat."),
    side: wordInput(sideWords)
      .optional()
      .describe(
        "Where the lead stands when the console lays the panes out: left (the default), right, top or bottom. The rest take the other side. It goes with a shape, a relation or neither, and with or without lead: unnamed, the first pane leads.",
      ),
    mark: z
      .record(paneInput, markSaidInput.nullable())
      .optional()
      .describe(
        `The word or two on a window, by its id or title: {"<id>": "chosen"}, or with a tone (${tonesDescribed}), {"<id>": {text: "chosen", tone: "good"}}. An empty string or null clears it.`,
      ),
    signal: z
      .record(paneInput, signalInput)
      .optional()
      .describe(
        'How much a pane wants the keeper, drawn as an outline, by its id or title: {"<id>": "needs-you"} outlines it in amber until it is answered, {"<id>": "critical"} in red, and null lowers it. Critical needs why, goes only on what you set out yourself, and you may hold one at a time; only you or the keeper lower it. It moves nothing, and goes alone or with any arrangement.',
      ),
    why: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "With signal, the one sentence the keeper reads on the pane you raise: what you need from them, or what is wrong. Critical needs it.",
      ),
    theme: z
      .record(paneInput, themeSaidInput)
      .optional()
      .describe(
        'Another theme for a window, by its id or title: {"<id>": "twin"} for the light or dark counterpart of the theme it would otherwise have, a theme\'s name, or "own" to give it back the keeper\'s own theme. It applies to the things you set out (a file, a diff, a report, a thread, a chore, a link, a note), not the app\'s own panes. Leave it out almost always, as with show\'s theme: the keeper chose their own theme, and a window in another draws the eye. Give it only when one thing should read apart from the rest, and prefer twin. It moves nothing, and goes alone or with any arrangement. Once the keeper has chosen a window\'s theme, yours no longer changes it.',
      ),
    gesture: z
      .record(paneInput, wordInput(gestureWords))
      .optional()
      .describe(
        `One small move on a window, by its id or title: {"<id>": "nod"}. The moves are ${gesturesDescribed}. It moves nothing else, and goes alone or with any arrangement.`,
      ),
    rest: wordInput(restWords)
      .optional()
      .describe(
        "What becomes of your other windows outside, the ones this arrangement does not name: stay (the default with seats) leaves them where they stand; beside steps them back beside the conversation, still out, so the panes you name stand alone.",
      ),
    back: z
      .boolean()
      .optional()
      .describe(
        "true puts your windows back in the seats they had before your last arrangement, wherever those seats came from: the way back after you rearranged. Say it again to go back further. It goes alone or with a mood.",
      ),
    over: wordInput(reachWords)
      .optional()
      .describe(
        'room (the default) arranges on the stage, the room beside the console; display arranges across the whole screen, where your windows may stand over the console. Say display when the keeper speaks of the screen, as in "a quarter of the screen".',
      ),
    mood: wordInput(moodWords)
      .optional()
      .describe(
        "How the panes move into place, as motion only: one of show's moods, for this call; left out, the temperament you are in now if you have one, else brisk. The answer names the mood it moved with.",
      ),
    temperament: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .optional()
      .describe(
        "Take on another of your temperaments from now on, one of the three your prompt names: your panes move with it whenever you name no mood, until you settle back to your favourite by yourself once you have rested a while. Naming your favourite settles you back now. It goes alone.",
      ),
    keep: sceneNameInput
      .optional()
      .describe(
        "Keep what you have out as a scene by this name, as it stands now: each thing, and its seat outside or its place beside your conversation. With panes, only those. Keeping a name you already keep replaces it. You keep up to twelve scenes.",
      ),
    from: z
      .string()
      .trim()
      .min(1)
      .max(2_000)
      .optional()
      .describe(
        "With keep, the place in the stead the scene belongs to, named as show's from names one (a project or folder you have worked in, by name or path); pressing that place sets the scene out. Left out, a scene whose things all rose from one project belongs to it.",
      ),
    scene: sceneNameInput
      .optional()
      .describe(
        "Set out a scene you kept, by its name: each thing again where it stood. It goes alone, or with a mood.",
      ),
    forget: sceneNameInput
      .optional()
      .describe("Let a scene you kept go, by its name. Nothing that is out moves."),
  })
  .strict();

type ArrangeArgs = z.infer<typeof arrangeArgs>;

const noKeeperSurface = "Not arranged: no keeper surface takes settings here.";

function sceneWork(
  settings: ShowSettings,
  target: ShowTarget,
  args: ArrangeArgs,
  temperament: Mood | undefined,
): Promise<string> | string | undefined {
  const { keep, from, scene, forget, panes, mood, ...layout } = args;
  if (keep === undefined && scene === undefined && forget === undefined) {
    return from === undefined ? undefined : fromWithoutKeep;
  }
  const laidOut = Object.values(layout).some((given) => given !== undefined);
  const asked = [keep, scene, forget].filter((name) => name !== undefined).length;
  if (laidOut || asked > 1) return sceneAlone;
  if (forget !== undefined)
    return panes === undefined && mood === undefined && from === undefined
      ? forgottenWords(target, forget)
      : sceneAlone;
  if (scene !== undefined)
    return panes === undefined && from === undefined
      ? sceneSetOutWords(settings, target, mood, scene, temperament)
      : sceneAlone;
  if (keep === undefined || mood !== undefined) return sceneAlone;
  const mine = ownPanes(settings, target);
  const named = panes === undefined ? undefined : typeof panes === "string" ? [panes] : panes;
  return keptSceneWords(settings, target, { name: keep, panes: named, from }, (said) =>
    paneCalled(said, mine),
  );
}

const fromWithoutKeep =
  "Not arranged: from names the place a scene belongs to, so it goes with keep; leave it out, or keep the scene.";

const sceneAlone =
  "Not arranged: keep, scene and forget each go alone (keep may take panes and from, scene a mood); ask for one at a time.";

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function askOf(args: ArrangeArgs, reading: Reading, temperament: Mood | undefined): ArrangementAsk {
  const meansBack = args.shape !== undefined && wordsForBack.has(args.shape.trim().toLowerCase());
  return {
    back: args.back === true || meansBack ? true : undefined,
    panes: typeof args.panes === "string" ? [args.panes] : args.panes,
    shape: meansBack ? undefined : reading.word("shape", shapeWords, args.shape),
    relation: reading.word("relation", relationWords, args.relation),
    seats: seatsOf(args.seats, reading),
    lead: args.lead,
    side: reading.word("side", sideWords, args.side),
    over: reading.word("over", reachWords, args.over),
    rest: reading.word("rest", restWords, args.rest),
    mood: reading.word("mood", moodWords, args.mood) ?? temperament,
  };
}

const wordsForBack: ReadonlySet<string> = new Set([
  "back",
  "previous",
  "before",
  "earlier",
  "last",
  "undo",
  "restore",
  "as before",
  "as it was",
]);

function onlyMarks({
  mark: _marks,
  signal: _signals,
  why: _why,
  theme: _theme,
  ...rest
}: ArrangeArgs): boolean {
  return Object.values(rest).every((asked) => asked === undefined);
}

const whyWithoutASignal =
  "Not arranged: why goes with signal, as the sentence the keeper reads on a pane you raise; name the signal, or leave why out.";

interface SignalAsked extends Signalling {
  said: string;
}

interface MarksAsked {
  marks: readonly Marking[];
  signals: readonly SignalAsked[];
  why: string | undefined;
  themes: ThemesAsked;
}

function looksAsked({ marks, signals, themes }: MarksAsked): boolean {
  return marks.length > 0 || signals.length > 0 || themesAsked(themes);
}

function heldWhileAway(
  settings: ShowSettings,
  target: ShowTarget,
  away: KeeperAway,
  asked: MarksAsked,
): string {
  const moved = awayArrangeWords(away);
  if (!looksAsked(asked)) return moved;
  return `${markedOnly(settings, target, asked)} ${moved}`;
}

function heldWhileBehind(
  settings: ShowSettings,
  target: ShowTarget,
  asked: MarksAsked,
  mood: Mood | undefined,
  gestures: readonly Gestured[],
): string {
  const marked = looksAsked(asked) ? [markedOnly(settings, target, asked)] : [];
  const moved = gestures.length === 0 ? undefined : settings.arrange(target, { gestures, mood });
  const moving =
    moved === undefined
      ? []
      : ["refused" in moved ? `Not moved: ${moved.error}.` : gesturedWords(gestures, false)];
  return [...marked, ...moving, behindArrangeWords].join(" ");
}

function markedOnly(
  settings: ShowSettings,
  target: ShowTarget,
  { marks, signals, why, themes }: MarksAsked,
): string {
  const signalled = signals.length === 0 ? [] : settings.signal(target, signals, why, true);
  if ("refused" in signalled) return `Not arranged: ${signalled.error}.`;
  const marked = marks.length === 0 ? [] : settings.mark(target, marks, signals.length === 0);
  if ("refused" in marked) return `Not arranged: ${marked.error}.`;
  const spends = marks.length === 0 && signals.length === 0;
  const themed = themes.asks.length === 0 ? [] : settings.theme(target, themes.asks, spends);
  if ("refused" in themed) return `Not arranged: ${themed.error}.`;
  return [
    ...(marks.length === 0 ? [] : [markedWords(marked)]),
    ...signalledWords(signalled, signals),
    ...themedWords(themed, settings.themeHonoured()),
    ...themeNotesOf(themes),
    ...(signals.length === 0 ? [] : [movedWords(signalled)]),
  ].join(" ");
}

interface ThemesAsked {
  asks: readonly ThemeAsk[];
  unknown: readonly string[];
  served: readonly string[];
  panes: readonly SettingWhat[];
}

const noThemes: ThemesAsked = { asks: [], unknown: [], served: [], panes: [] };

function themesAsked({ asks, unknown, panes }: ThemesAsked): boolean {
  return asks.length > 0 || unknown.length > 0 || panes.length > 0;
}

async function themesOf(
  asked: NonNullable<ArrangeArgs["theme"]>,
  settings: ShowSettings,
  target: ShowTarget,
): Promise<ThemesAsked | string> {
  const mine = ownPanes(settings, target);
  const said = Object.entries(asked);
  const served = said.some(([, theme]) => typeof theme === "string")
    ? await servedThemes(target)
    : [];
  const asks: ThemeAsk[] = [];
  const unknown: string[] = [];
  const panes: SettingWhat[] = [];
  for (const [named, theme] of said) {
    const id = paneCalled(named, mine);
    const setting = mine.find((pane) => pane.setting.id === id)?.setting;
    if (setting === undefined)
      return (
        sharedNameWords(named, mine) ??
        `theme names ${quoted(named)}, and nothing you set out is out as that; shown lists what is out`
      );
    const read = themeRead(theme, served);
    const own = "theme" in read && read.theme === ownTheme;
    if (!takesATheme(setting.what)) {
      if (!own) panes.push(setting.what);
    } else if ("theme" in read) asks.push({ id: setting.id, theme: own ? undefined : read.theme });
    else if (!unknown.includes(read.unknown)) unknown.push(read.unknown);
  }
  return { asks, unknown, served, panes };
}

function themedAlongside(
  settings: ShowSettings,
  target: ShowTarget,
  themes: ThemesAsked,
): string[] {
  if (themes.asks.length === 0) return themeNotesOf(themes);
  const themed = settings.theme(target, themes.asks, false);
  if ("refused" in themed) return [`Theme not changed: ${themed.error}.`, ...themeNotesOf(themes)];
  return [...themedWords(themed, settings.themeHonoured()), ...themeNotesOf(themes)];
}

function themeNotesOf({ unknown, served, panes }: ThemesAsked): string[] {
  return [
    ...(panes.length === 0 ? [] : [appPanesWords(panes)]),
    ...(unknown.length === 0 ? [] : [unservedThemeWords(unknown, served, "arrange")]),
  ];
}

function themedWords(themed: readonly Themed[], honoured: boolean): string[] {
  const held = themed.filter(({ held }) => held).map(({ setting }) => setting);
  const changed = themed.filter(({ held }) => !held).map((one) => themeChangeWords(one, honoured));
  return [...changed, ...(held.length === 0 ? [] : [keeperChoseWords(held)])];
}

function themeChangeWords({ setting, before }: Themed, honoured: boolean): string {
  const name = quotedNameOf(setting.what);
  const after = setting.theme;
  if (after === undefined)
    return before === undefined
      ? `${name} has the keeper's own theme already, so there was nothing to change.`
      : `${name} has the keeper's own theme again.`;
  const subject = `The theme of ${name}`;
  if (!honoured) return unhonouredWords(subject, after);
  return after === before ? `${subject} is ${after} already.` : `${subject} is ${after} now.`;
}

function signalsOf(
  asked: ArrangeArgs["signal"],
  settings: ShowSettings,
  target: ShowTarget,
  reading: Reading,
): SignalAsked[] | string {
  if (asked === undefined) return [];
  const mine = ownPanes(settings, target);
  const signals: SignalAsked[] = [];
  for (const [named, word] of Object.entries(asked)) {
    const id = paneCalled(named, mine);
    if (id === undefined)
      return (
        sharedNameWords(named, mine) ??
        `signal names ${quoted(named)}, and nothing you set out is out as that; shown lists what is out`
      );
    const said = word ?? noSignal;
    const signal = reading.word("signal", signalWords, said);
    signals.push({ id, signal: signal === noSignal ? undefined : signal, said });
  }
  return signals;
}

function signalledAlongside(
  settings: ShowSettings,
  target: ShowTarget,
  signals: readonly SignalAsked[],
  why: string | undefined,
): string[] {
  if (signals.length === 0) return [];
  const signalled = settings.signal(target, signals, why, false);
  return "refused" in signalled
    ? [`Not signalled: ${signalled.error}.`]
    : signalledWords(signalled, signals);
}

function signalledWords(signalled: readonly Signalled[], asked: readonly SignalAsked[]): string[] {
  return signalled.map(({ setting, before }, at) => {
    const said = asked[at]?.said;
    const after = setting.signal;
    const nearest =
      after === undefined || said === undefined || sameWords(said, after)
        ? ""
        : ` (${after}, the nearest signal to ${quoted(said.trim().toLowerCase())})`;
    return `${signalChangeWords(quotedNameOf(setting.what), before, after)}${nearest}.`;
  });
}

function signalChangeWords(
  name: string,
  before: SettingSignal | undefined,
  after: SettingSignal | undefined,
): string {
  if (before === after)
    return after === undefined
      ? `${name} carries no signal, so there was nothing to lower`
      : `${name} ${signalStates[after]} already`;
  if (after === "critical")
    return `${name} is critical now: the keeper sees it outlined in red with your reason, and it stays out until they have seen it`;
  if (after === "needs-you")
    return before === "critical"
      ? `${name} is no longer critical, and needs the keeper now, outlined in amber`
      : `${name} needs the keeper now: it is outlined in amber until they answer it`;
  return before === "critical"
    ? `${name} is no longer critical`
    : `${name} no longer needs the keeper`;
}

const signalStates: Readonly<Record<SettingSignal, string>> = {
  "needs-you": "needs the keeper",
  critical: "is critical",
};

function movedWords(signalled: readonly Signalled[]): string {
  const changed = signalled.some(({ setting, before }) => setting.signal !== before);
  return changed ? "Nothing else moved." : "Nothing moved.";
}

function sameWords(said: string, word: string): boolean {
  const plainly = (words: string) =>
    words
      .toLowerCase()
      .replace(/[^a-z]+/g, " ")
      .trim();
  return plainly(said) === plainly(word);
}

function ownPanes(settings: ShowSettings, target: ShowTarget): OwnPane[] {
  return settings
    .standingFor(target, "another")
    .out.filter(({ setting }) => setting.origin === "creature")
    .map(({ setting, where }) => ({ setting, outside: where === "outside" }));
}

function marksOf(
  asked: ArrangeArgs["mark"],
  settings: ShowSettings,
  target: ShowTarget,
  reading: Reading,
): Marking[] | string {
  if (asked === undefined) return [];
  const mine = ownPanes(settings, target);
  const marks: Marking[] = [];
  for (const [said, words] of Object.entries(asked)) {
    const id = paneCalled(said, mine);
    if (id === undefined)
      return (
        sharedNameWords(said, mine) ??
        `mark names ${quoted(said)}, and nothing you set out is out as that; shown lists what is out`
      );
    const tone = reading.word("tone", toneWords, toneSaidOf(words));
    const before = mine.find(({ setting }) => setting.id === id)?.setting.mark;
    const mark = markOf(words) ?? (onlyATone(words) ? before : undefined);
    if (onlyATone(words) && mark === undefined)
      return `a tone colours a mark, and ${quoted(said)} has none; give the mark's text with it`;
    marks.push({ id, mark, tone });
  }
  return marks;
}

function onlyATone(words: MarkSaid | null): boolean {
  return typeof words === "object" && words !== null && words.text === undefined;
}

function markedWords(marked: readonly Setting[]): string {
  const each = marked.map(({ what, mark, markTone }) =>
    mark === undefined
      ? `${quotedNameOf(what)} carries no mark now`
      : `the keeper reads ${JSON.stringify(mark)}${markTone === undefined ? "" : `, in ${markTone},`} on ${quotedNameOf(what)}`,
  );
  return `Marked: ${each.join("; ")}.`;
}

interface Gestured extends PaneGesture {
  what: SettingWhat;
}

function gesturesOf(
  asked: ArrangeArgs["gesture"],
  settings: ShowSettings,
  target: ShowTarget,
  reading: Reading,
): Gestured[] | string {
  if (asked === undefined) return [];
  const mine = ownPanes(settings, target);
  const gestured: Gestured[] = [];
  for (const [said, word] of Object.entries(asked)) {
    const id = paneCalled(said, mine);
    const setting = mine.find((pane) => pane.setting.id === id)?.setting;
    if (setting === undefined)
      return (
        sharedNameWords(said, mine) ??
        `gesture names ${quoted(said)}, and nothing you set out is out as that; shown lists what is out`
      );
    const name = reading.word("gesture", gestureWords, word);
    if (name !== undefined) gestured.push({ id: setting.id, name, what: setting.what });
  }
  return gestured;
}

function gesturedWords(gestured: readonly Gestured[], alone: boolean): string {
  const each = gestured.map(({ what, name }) => `${quotedNameOf(what)} to ${name}`);
  const [only] = each;
  const asked =
    each.length === 1 && only !== undefined
      ? `Asked for a small move: ${only}. The app plays it unless the keeper is working in that window, so it may go unseen.`
      : `Asked for small moves: ${each.join("; ")}. The app plays each unless the keeper is working in that window, so one may go unseen.`;
  return alone ? `${asked} Nothing else moved.` : asked;
}

function seatsOf(asked: ArrangeArgs["seats"], reading: Reading): SeatedPane[] | undefined {
  if (asked === undefined) return undefined;
  const pairs = Array.isArray(asked)
    ? asked.map(({ id, seat }): [string, unknown] => [id, seat])
    : Object.entries(asked);
  const seats = pairs.flatMap(([id, written]) => {
    const seat = reading.seat(written);
    return seat === undefined ? [] : [{ id, seat }];
  });
  return seats.length === 0 ? undefined : seats;
}

function nowStanding(settings: ShowSettings, target: ShowTarget): string {
  const { out } = settings.standingFor(target);
  const mine = out.filter(({ setting }) => setting.origin === "creature");
  const standing = standingWords(mine, "Outside now") ?? "Nothing of yours is outside.";
  const overlap = overlapWords(out);
  return overlap === undefined ? standing : `${standing} ${overlap}`;
}

function askedWords({ panes }: Arrangement): string {
  return `Asked: the arrangement of ${countedPanes(panes)} went to the console, which has not answered yet. shown will tell where things stand.`;
}

function arrangedWords(
  arrangement: Arrangement,
  { arrangement: answer }: PlacementsReport,
  standing: string,
  how: How,
): string {
  const said = saidOnOneLine(answer?.said ?? "", longestSaid);
  return [
    `${how.back ? wentBackWords(arrangement, how) : doneWords(arrangement, how)}.`,
    standing,
    ...(said === "" ? [] : [`The console says: ${said}`]),
  ].join(" ");
}

const longestSaid = 900;

interface How {
  back: boolean;
  moodSaid: string | undefined;
}

function movingWords(mood: Arrangement["mood"], { moodSaid }: How): string {
  return mood === undefined ? "" : `, moving ${mannerOf(mood, moodSaid)}`;
}

function wentBackWords({ seats, mood }: Arrangement, how: How): string {
  const moving = movingWords(mood, how);
  const count = seats?.length ?? 0;
  const back =
    count === 1 ? "1 pane is back in the seat it" : `${count} panes are back in the seats they`;
  return `Went back one arrangement${moving}: ${back} had before it`;
}

function doneWords(arrangement: Arrangement, how: How): string {
  const { panes, seats, mood } = arrangement;
  const moving = movingWords(mood, how);
  const left = seats === undefined ? 0 : panes.length - seats.length;
  if (seats === undefined || left <= 0)
    return `Arranged ${countedPanes(panes)}${howWords(arrangement)}${moving}`;
  const stays =
    left === 1 ? "the other 1 stays where it stood" : `the other ${left} stay where they stood`;
  return `Seated ${countedPanes(seats)} where you composed${moving}; ${stays}`;
}

function howWords({ shape, relation, seats, side }: Arrangement): string {
  const led = side === undefined ? "" : `, the large seat ${sideSaid[side]}`;
  if (shape !== undefined) return ` as ${shape}${led}`;
  if (relation !== undefined) return ` as ${relation}${led}`;
  return seats === undefined
    ? `, the layout left to the console${led}`
    : " in the seats you composed";
}

const sideSaid: Readonly<Record<NonNullable<Arrangement["side"]>, string>> = {
  left: "on the left",
  right: "on the right",
  top: "at the top",
  bottom: "at the bottom",
};

function countedPanes(panes: readonly unknown[]): string {
  return panes.length === 1 ? "1 pane" : `${panes.length} panes`;
}
