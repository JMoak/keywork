export const usage = `keywork: a coding agent you drive from the keyboard

Usage:
  keywork [panes] [--fresh] [--workspace <slug>]            tiled multi-session workspace
  keywork run "<prompt>" [--model <model>] [--json] [--debug]
              [--workspace <slug>] [--bot <slug>]
              [--preset careful|standard|open]
              [--session-dir <dir>]                         one-shot headless run
  keywork sessions [list|tree|fork] [id] [ref]              inspect and fork session trees
  keywork sessions handoff <id> [--json]                    preview saved history for a fresh program
  keywork sessions export [id] [--tree] [--out <path>]      write a session to one HTML file
  keywork sessions decisions [--out <path>]                 tool-call decisions as JSON Lines
  keywork sessions remove <id> [--yes]                      move a session to the trash
  keywork sessions restore <id> | trash | purge [--yes]     bring one back, list, empty the trash
  keywork connect [target|url]                              add or verify an inference provider
                  [--group local|flagship|openrouter]
                  [--first-model]                          guided connection and model selection
                  [--console]                              run inside a console: model selection,
                                                            no terminal follow-up (setup is an alias)
  keywork init                                              set up the workspace at its anchor
  keywork workspace [list|new|use|rm] [slug]                named workspaces over this root
  keywork bot [list|new|rm] [slug] [purpose] [--global]     personas with their own memory
  keywork memory drift [range]                              ask whether touched notes still hold
  keywork memory forget --session <id> [--apply]            stage removal of a session's memory
  keywork memory sync [setup|merge ...]                     heal a synced vault, join more hosts
  keywork skills history <name> [--restore <version>]       a skill's actor ledger and versions
  keywork skills pin|unpin|archive|curate [name] [--apply]  curator hygiene for agent skills
  keywork extensions                                        list extensions and their standing
  keywork mcp [list|login|logout] [server]                  sign in to MCP servers that ask for it
  keywork link <dir>                                        widen the workspace to another folder
  keywork trust | untrust                                   grant or revoke workspace trust
  keywork permissions [list]                                what runs here without asking
  keywork permissions revoke <action> <resource>            take a workspace grant back
  keywork doctor                                            show what your terminal supports
  keywork models bench <provider/model> [--repeats <n>]
                [--decide] [--json]                         measure a model for a task class
  keywork campaign list | create --file <json> | show <id>   use the running workspace controller
  keywork campaign watch <id> [--after <sequence>] [--json]  monitor activity, costs, achievements
  keywork campaign command <id> --file <json>                steer with an explicit revision
  keywork campaign export <id> <artifactId> <destination>    export an immutable artifact
  keywork creatures report [--json] | promote|demote <rule class>
                | review [<id> approve|deny] | overturn <id>    the keeper's shadowed and decided calls
  keywork node install|uninstall|status|run|reset|firewall  the always-on node for this machine
  keywork serve [--home] [--port <n>|0] [--model <model>]
                [--preset careful|standard|open]
                [--session-dir <dir>] [--no-checkpoints]    HTTP + SSE server on 127.0.0.1
  keywork attach [--pane <kind>] [--session <id>]
                 [--url <url>] [--token <token>]            mount a pane over keywork serve
                 kinds: conversation, session-tree, browser, diff, memory,
                 mcp, arcs, bots, workspaces, permissions, context
  keywork --version                                         print the version and exit
  keywork --help                                            print this usage and exit
  keywork chat [--model <model>] [--continue] [--workspace <slug>]
               [--resume <session-id>]                      engine smoke REPL (debug)

Exit codes (keywork run): 0 completed · 1 failed · 2 usage · 3 unresolved · 4 denied · 130 interrupted
`;

export const nonInteractiveUsage = `Scripts want \`keywork run "<prompt>" [--json]\`.

${usage}`;

export const exitCodes = {
  completed: 0,
  failed: 1,
  usage: 2,
  unresolved: 3,
  denied: 4,
  interrupted: 130,
} as const;

export type ExitClass = keyof typeof exitCodes;

export const commandNames = [
  "panes",
  "chat",
  "run",
  "sessions",
  "connect",
  "setup",
  "init",
  "workspace",
  "bot",
  "memory",
  "skills",
  "extensions",
  "mcp",
  "link",
  "trust",
  "untrust",
  "permissions",
  "doctor",
  "models",
  "campaign",
  "creatures",
  "node",
  "serve",
  "attach",
] as const;

export type CommandName = (typeof commandNames)[number];

export type WithoutTerminal =
  | { behavior: "runs" }
  | { behavior: "runs"; note: string }
  | { behavior: "refused"; reason: string };

export const withoutTerminal: Readonly<Record<CommandName, WithoutTerminal>> = {
  panes: { behavior: "refused", reason: "panes needs a terminal" },
  chat: { behavior: "refused", reason: "chat needs a terminal" },
  run: { behavior: "runs", note: "--json streams one event per line for scripts" },
  sessions: { behavior: "runs", note: "fork cleanup confirmations are skipped, never assumed" },
  connect: { behavior: "runs", note: "answers are read line by line from stdin" },
  setup: { behavior: "runs", note: "answers are read line by line from stdin" },
  init: { behavior: "runs", note: "confirmations are skipped, never assumed" },
  workspace: { behavior: "runs", note: "removal confirmations are skipped, never assumed" },
  bot: { behavior: "runs", note: "removal confirmations are skipped, never assumed" },
  memory: { behavior: "runs", note: "forget is a dry run unless --apply is given" },
  skills: { behavior: "runs", note: "archive and curate are dry runs unless --apply is given" },
  extensions: { behavior: "runs", note: "activates each extension to report its standing" },
  mcp: { behavior: "runs", note: "login prints the sign-in link and waits for the browser" },
  link: { behavior: "runs", note: "confirmations are skipped, never assumed" },
  trust: { behavior: "runs" },
  untrust: { behavior: "runs" },
  permissions: { behavior: "runs" },
  doctor: { behavior: "runs" },
  models: { behavior: "runs", note: "bench prints its report; --json prints it as JSON" },
  campaign: {
    behavior: "runs",
    note: "uses the running workspace controller; create never starts execution",
  },
  creatures: {
    behavior: "runs",
    note: "promote needs an accepted calibration; overturn demotes the class",
  },
  node: { behavior: "runs", note: "run blocks until stopped" },
  serve: { behavior: "runs", note: "prints the URL and token, then runs until SIGINT" },
  attach: { behavior: "refused", reason: "attach needs a terminal" },
};

export type Dispatch =
  | { kind: "command"; command: CommandName; rest: string[] }
  | { kind: "version" }
  | { kind: "help" }
  | { kind: "usage"; exitCode: typeof exitCodes.usage; reason: string };

const versionFlags = new Set(["--version", "-V"]);
const helpWords = new Set(["help", "--help", "-h"]);
const helpFlags = new Set(["--help", "-h"]);

export function dispatchCommand(argv: readonly string[], interactive: boolean): Dispatch {
  const [first] = argv;
  if (first !== undefined && versionFlags.has(first)) return { kind: "version" };
  if (first !== undefined && helpWords.has(first)) return { kind: "help" };
  if (argsBeforeTerminator(argv).some((arg) => helpFlags.has(arg))) return { kind: "help" };
  const word = first !== undefined && !first.startsWith("-") ? first : undefined;
  if (word === undefined) {
    if (interactive) return { kind: "command", command: "panes", rest: [...argv] };
    return usageRefusal("no command given and no terminal attached");
  }
  if (!isCommandName(word)) {
    return usageRefusal(`unknown command "${word}" · keywork --help lists the commands`);
  }
  const posture = withoutTerminal[word];
  if (!interactive && posture.behavior === "refused") return usageRefusal(posture.reason);
  return { kind: "command", command: word, rest: argv.slice(1) };
}

export function isCommandName(word: string): word is CommandName {
  return (commandNames as readonly string[]).includes(word);
}

function usageRefusal(reason: string): Dispatch {
  return { kind: "usage", exitCode: exitCodes.usage, reason };
}

function argsBeforeTerminator(argv: readonly string[]): readonly string[] {
  const terminator = argv.indexOf("--");
  return terminator === -1 ? argv : argv.slice(0, terminator);
}
