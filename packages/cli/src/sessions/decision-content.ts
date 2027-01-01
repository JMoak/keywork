import {
  arrangeToolName,
  delegateToolName,
  type MachinePane,
  machinePaneIn,
  meansEverything,
  type SettingKind,
  settingKinds,
  showToolName,
  withdrawToolName,
} from "@keywork/engine";

export function contentFreeArguments(
  tool: string,
  args: Record<string, unknown>,
): object | undefined {
  switch (tool) {
    case showToolName:
      return { what: shownKinds(args.what), say: typeof args.say === "string" };
    case arrangeToolName:
      return {
        ...paneSelectors(args.panes),
        marks: mapSize(args.mark),
        signals: mapSize(args.signal),
        scene: typeof args.scene === "string",
        keep: typeof args.keep === "string",
        forget: typeof args.forget === "string",
      };
    case withdrawToolName:
      return { ...paneSelectors(args.id), except: items(args.except).filter(isName).length };
    case "message":
      return { remote: typeof args.node === "string", characters: lengthOf(args.text) };
    case delegateToolName:
      return { bot: typeof args.bot === "string", characters: lengthOf(args.prompt) };
    case "schedule":
      return {
        recurring: typeof args.every_minutes === "number",
        check: typeof args.check === "string",
        tools: ["read-only", "write", "act"].find((posture) => posture === args.tools),
        grants: Array.isArray(args.grants) ? args.grants.filter(isGrantRule).length : 0,
      };
    case "skill_create":
    case "skill_rewrite":
      return { characters: lengthOf(args.body) };
    case "write":
      return { characters: lengthOf(args.content) };
    case "edit":
    case "skill_patch":
      return { removed: lengthOf(args.oldText), added: lengthOf(args.newText) };
  }
}

function shownKinds(what: unknown): Record<string, number> {
  const counts = new Map<string, number>();
  for (const item of items(what)) {
    const name = shownKind(item);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

function shownKind(what: unknown): SettingKind | MachinePane | "unknown" {
  if (!isMap(what)) return "unknown";
  if (what.kind === "pane") return machinePaneIn({ what }) ?? "pane";
  return settingKinds.find((kind) => kind === what.kind) ?? "unknown";
}

function paneSelectors(value: unknown): { all: boolean; named: number } {
  const supplied = items(value);
  const names = supplied.filter(isName);
  const all = supplied.length === 1 && meansEverything(names, []);
  return { all, named: all ? 0 : names.length };
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isGrantRule(value: unknown): boolean {
  return isMap(value) && isName(value.action) && isName(value.resource);
}

function mapSize(value: unknown): number {
  return isMap(value) ? Object.keys(value).length : 0;
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function items(value: unknown): readonly unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function lengthOf(value: unknown): number | undefined {
  return typeof value === "string" ? value.length : undefined;
}
