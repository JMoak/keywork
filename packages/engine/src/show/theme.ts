import { quotedNameOf } from "./naming.ts";
import {
  ownTheme,
  type Setting,
  type SettingOrigin,
  type SettingWhat,
  twinTheme,
} from "./setting.ts";
import { listed, quoted, vocabularyOf } from "./words.ts";

export interface ThemeAsk {
  id: string;
  theme: string | undefined;
}

export interface Themed {
  setting: Setting;
  before: string | undefined;
  held: boolean;
}

export type ThemeChoice = Pick<Setting, "theme" | "themeBy">;

export type ThemeRead = { theme: string } | { unknown: string };

export type ThemeTaker = "show" | "arrange";

export function takesATheme({ kind }: SettingWhat): boolean {
  return kind !== "pane";
}

export function themeAfter(
  { theme, origin, what }: { theme?: string | undefined; origin: SettingOrigin; what: SettingWhat },
  replaced: Setting | undefined,
): ThemeChoice {
  if (origin !== "creature") return {};
  if (replaced?.themeBy === "keeper") return { themeBy: "keeper" };
  if (theme === ownTheme || !takesATheme(what)) return {};
  if (theme !== undefined) return { theme, themeBy: "creature" };
  return replaced?.theme === undefined ? {} : { theme: replaced.theme, themeBy: "creature" };
}

export function themedAs(
  { theme: _theme, themeBy: _by, ...plain }: Setting,
  choice: ThemeChoice,
): Setting {
  return { ...plain, ...choice };
}

export function sameTheme(setting: Setting, choice: ThemeChoice): boolean {
  return setting.theme === choice.theme && setting.themeBy === choice.themeBy;
}

export function themeRead(said: string | null, served: readonly string[]): ThemeRead {
  if (said === null) return { theme: ownTheme };
  const word = themeWordsAmong(served).understood(said);
  return word === undefined ? { unknown: said } : { theme: word };
}

export function unservedThemeWords(
  unknown: readonly string[],
  served: readonly string[],
  taker: ThemeTaker,
): string {
  const called = listed(
    unknown.map((said) => quoted(said)),
    "or",
  );
  const plain = taker === "arrange" ? [twinTheme, ownTheme] : [twinTheme];
  const takes =
    served.length === 0
      ? `this app serves no themes by name, and theme takes ${listed(plain, "or")}`
      : `theme takes ${listed([...plain, `one of ${listed(served, "or")}`], "or")}`;
  return `No theme here is called ${called}, so its theme did not change; ${takes}.`;
}

export function keeperChoseWords(settings: readonly Setting[]): string {
  const names = namesOf(settings.map(({ what }) => what));
  return settings.length === 1
    ? `The keeper chose the theme of ${names}, so yours was not applied to it.`
    : `The keeper chose the themes of ${names}, so yours was not applied to them.`;
}

export function appPanesWords(panes: readonly SettingWhat[]): string {
  const names = namesOf(panes);
  return panes.length === 1
    ? `${names} is one of the app's own panes, which keep the keeper's theme, so yours was not applied to it.`
    : `${names} are the app's own panes, which keep the keeper's theme, so yours was not applied to them.`;
}

export function unhonouredWords(subject: string, theme: string): string {
  return `${subject} is recorded as ${theme}, but ${keptInTheirOwnTheme}.`;
}

export function themedListedWords(themed: readonly Setting[], honoured: boolean): string {
  const each = themed.map(({ what, theme }) => `${quotedNameOf(what)} in ${theme}`).join("; ");
  return honoured
    ? `Another theme: ${each}.`
    : `Another theme is recorded: ${each}; ${keptInTheirOwnTheme}.`;
}

export function ownThemeAgainWords(settings: readonly Setting[]): string {
  const names = namesOf(settings.map(({ what }) => what));
  return `${names} ${settings.length === 1 ? "has" : "have"} the keeper's own theme again.`;
}

const keptInTheirOwnTheme =
  "the keeper has the app keep every window in their own theme, so it does not show";

function namesOf(whats: readonly SettingWhat[]): string {
  return listed(
    whats.map((what) => quotedNameOf(what)),
    "and",
  );
}

function themeWordsAmong(served: readonly string[]) {
  return vocabularyOf([twinTheme, ownTheme, ...served], {
    aliases: {
      pair: twinTheme,
      paired: twinTheme,
      counterpart: twinTheme,
      opposite: twinTheme,
      "opposite appearance": twinTheme,
      "other appearance": twinTheme,
      contrast: twinTheme,
      contrasting: twinTheme,
      inverse: twinTheme,
      inverted: twinTheme,
      invert: twinTheme,
      flip: twinTheme,
      flipped: twinTheme,
      "light or dark": twinTheme,
      "dark or light": twinTheme,
      none: ownTheme,
      null: ownTheme,
      off: ownTheme,
      default: ownTheme,
      plain: ownTheme,
      normal: ownTheme,
      reset: ownTheme,
      clear: ownTheme,
      keeper: ownTheme,
      "keeper own": ownTheme,
      their: ownTheme,
      "their own": ownTheme,
    },
    filler: ["the", "a", "an", "its", "s", "theme", "look", "colours", "colors", "palette"],
  });
}
