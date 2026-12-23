import type { Permit } from "../agent.ts";
import { modeLabel } from "./claude-modes.ts";
import { type Fields, fieldsOf, listIn, textIn } from "./fields.ts";
import type { AskChoice } from "./types.ts";

export interface Offered {
  readonly choice: AskChoice;
  readonly permissions?: unknown;
}

/** The answers one request takes: yes, yes with each change the program suggests, no, and stop. */
export function answersOffered(tool: string, suggestions: readonly unknown[]): Offered[] {
  const words = tool === "ExitPlanMode" ? aboutThePlan : aboutAStep;
  return [
    { choice: { id: "allow", label: words.allow, verdict: "granted" } },
    ...suggestions.map((suggested, index) => ({
      choice: {
        id: `allow-${index + 1}`,
        ...worded(fieldsOf(suggested), words.allow),
        verdict: "granted" as const,
      },
      permissions: suggested,
    })),
    { choice: { id: "deny", label: words.deny, verdict: "denied" } },
    { choice: { id: stop, label: "Deny and stop", verdict: "denied" } },
  ];
}

export function replyTo(permit: Permit, offered: readonly Offered[], input: Fields): Fields {
  if (!permit.allowed) return refusal(permit);
  const picked = offered.find(({ choice }) => choice.id === permit.choice);
  return {
    behavior: "allow",
    updatedInput: input,
    ...(picked?.permissions !== undefined && { updatedPermissions: [picked.permissions] }),
  };
}

export function refusal({ told, endsRun, choice }: Extract<Permit, { allowed: false }>): Fields {
  return {
    behavior: "deny",
    message: told === "" ? passedOver : told,
    ...((endsRun === true || choice === stop) && { interrupt: true }),
  };
}

const stop = "stop";

const aboutAStep = { allow: "Allow", deny: "Deny" };
const aboutThePlan = { allow: "Go ahead with this plan", deny: "Keep planning" };

const passedOver =
  "Not answered: the keeper wrote something else instead, so this was not done. Read what they said and go on from there.";

function worded(suggested: Fields, allow: string): Pick<AskChoice, "label" | "note"> {
  const where = textIn(suggested, "destination") ?? "session";
  const reach = reaches[where] ?? `(${where})`;
  const kept = keptIn[where];
  const said = (what: string) => ({
    label: `${allow}, ${what} ${reach}`,
    ...(kept !== undefined && { note: `Claude keeps this in ${kept}.` }),
  });
  switch (suggested.type) {
    case "setMode":
      return said(`and use “${modeLabel(textIn(suggested, "mode") ?? "")}”`);
    case "addDirectories":
      return said(`and let it work in ${listIn(suggested, "directories").join(", ")}`);
    case "addRules": {
      const rules = listIn(suggested, "rules").map(ruleInWords).join(", ");
      if (suggested.behavior === "allow") return said(`and don't ask again about ${rules}`);
      if (suggested.behavior === "deny") return said(`and refuse ${rules}`);
      return said(`and always ask about ${rules}`);
    }
    default:
      return {
        label: `${allow}, with the change Claude suggests to its own permissions`,
        note: JSON.stringify(suggested),
      };
  }
}

const reaches: Readonly<Record<string, string>> = {
  session: "in this conversation",
  cliArg: "in this conversation",
  localSettings: "in this folder",
  projectSettings: "in this folder, for everyone who works in it",
  userSettings: "everywhere",
};

const keptIn: Readonly<Record<string, string>> = {
  localSettings: "your own settings for this folder",
  projectSettings: "the folder's shared settings",
  userSettings: "your own Claude settings",
};

function ruleInWords(rule: unknown): string {
  const tool = textIn(fieldsOf(rule), "toolName") ?? "";
  const content = textIn(fieldsOf(rule), "ruleContent");
  const served = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (served !== null) return `${served[2]} of ${served[1]}`;
  if (content === undefined || content === "") return deeds[tool]?.all ?? tool;
  const what = content.replace(/^domain:/, "");
  return `${deeds[tool]?.some ?? tool} \`${what}\``;
}

const commands = { all: "any command", some: "commands like" };
const changes = { all: "any change to a file", some: "changes to" };
const readings = { all: "reading any file", some: "reading" };

const deeds: Readonly<Record<string, { all: string; some: string }>> = {
  Bash: commands,
  PowerShell: commands,
  Edit: changes,
  Write: changes,
  NotebookEdit: changes,
  Read: readings,
  WebFetch: { all: "fetching any page", some: "fetching pages from" },
  WebSearch: { all: "searching the web", some: "searching the web for" },
};
