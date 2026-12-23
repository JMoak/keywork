import { type Message, messageText, toolCalls } from "../messages.ts";
import { toolActivityOf } from "../tool-activity.ts";

export function inSections(sections: readonly (string | undefined)[]): string {
  return sections
    .flatMap((section) => {
      const text = section?.trim();
      return text === undefined || text === "" ? [] : [text];
    })
    .join("\n\n");
}

export function retellingOf(history: readonly Message[]): string | undefined {
  const told: string[] = [];
  let length = 0;
  for (const message of [...history].reverse()) {
    const line = lineOf(message);
    if (line === undefined) continue;
    length += line.length;
    if (length > longestRetelling) break;
    told.unshift(line);
  }
  return told.length === 0 ? undefined : [retellingHeading, ...told].join("\n");
}

const longestRetelling = 8_000;
const longestLine = 800;

const retellingHeading =
  "This conversation began earlier. What was said and done so far, shortened, newest last; go on from there and do not repeat it back:";

function lineOf(message: Message): string | undefined {
  if (message.role !== "user" && message.role !== "assistant") return undefined;
  const said = messageText(message).replace(/\s+/g, " ").trim();
  const did = toolCalls(message).map((call) => toolActivityOf(call.name, call.arguments));
  const parts = [said, ...(did.length === 0 ? [] : [`(did: ${did.join("; ")})`])].filter(
    (part) => part !== "",
  );
  if (parts.length === 0) return undefined;
  return `- ${message.role === "user" ? "Keeper" : "You"}: ${shortened(parts.join(" "))}`;
}

function shortened(text: string): string {
  return text.length > longestLine ? `${text.slice(0, longestLine)}…` : text;
}
