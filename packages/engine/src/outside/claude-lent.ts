import type { ToolOutcome } from "../agent.ts";
import { type ServedMcp, servedMcp } from "../mcp/server.ts";
import type { Tool } from "../tools.ts";
import { engineVersion } from "../version.ts";
import { type Fields, fieldsOf, listIn, textIn } from "./fields.ts";

export type RunLent = (id: string, name: string, args: unknown) => Promise<ToolOutcome>;

/** The engine's own tools, served to the program over the pipe the two already share. */
export class LentTools {
  private readonly server: ServedMcp<string>;
  private listed = false;

  constructor(
    private readonly tools: readonly Tool[],
    run: RunLent,
  ) {
    this.server = servedMcp({
      name: serverName,
      version: engineVersion,
      tools: tools.map(({ name, description, parameters }) => ({
        name,
        description,
        inputSchema: fieldsOf(parameters),
        call: async (args, id) => {
          const { output, isError } = await run(id, name, args);
          return { text: output, isError };
        },
      })),
    });
  }

  get servers(): readonly string[] {
    return this.tools.length === 0 ? [] : [serverName];
  }

  get leftAside(): boolean {
    return this.tools.length > 0 && !this.listed;
  }

  async answer(request: Fields): Promise<Fields> {
    const message = fieldsOf(request.message);
    const { body } = await this.server.answer(message, callIdIn(message));
    if (message.method !== "tools/list") return { mcp_response: body ?? nothingToSay };
    this.listed = true;
    return { mcp_response: { ...body, result: alwaysShown(fieldsOf(body?.result)) } };
  }
}

export function isLent(tool: string): boolean {
  return tool.startsWith(`mcp__${serverName}__`);
}

const serverName = "keywork";
const nothingToSay = { jsonrpc: "2.0", id: 0, result: {} };

// Without this mark the program names a server's tools but keeps what they do behind a search.
const shownFromTheStart = { "anthropic/alwaysLoad": true };

function alwaysShown(listing: Fields): Fields {
  const tools = listIn(listing, "tools").map((tool) => ({
    ...fieldsOf(tool),
    _meta: shownFromTheStart,
  }));
  return { ...listing, tools };
}

function callIdIn(message: Fields): string {
  const meta = fieldsOf(fieldsOf(message.params)._meta);
  return textIn(meta, "claudecode/toolUseId") ?? crypto.randomUUID();
}
