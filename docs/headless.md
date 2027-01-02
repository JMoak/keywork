# keywork headless contract

> The stable surface scripts and CI depend on: `keywork run` exit codes, the `--json` event
> stream, and what every command does without a terminal. Decided in
> [`backlog/108-survivability-and-launch-rail.md`](backlog/108-survivability-and-launch-rail.md)
> (A20, on top of 103's A20 and 105's IR-18). Golden fixtures live in
> `packages/cli/src/fixtures/headless/`, one per exit class; `run.test.ts` keeps them honest.

## `keywork run "<prompt>" [--json] [--preset <name>] [--model <ref>] [--session-dir <dir>] [--debug]`

Runs one session to completion and mounts nothing else: no server, no TUI, no panes.
The session is composed exactly as a pane's would be (`compose.ts`): project instructions and
workspace memory once the project is trusted, the anchor root and linked folders in the tool
scope, discovered skills, configured MCP servers, and `--workspace <slug>` selecting the named
workspace's vault and session dir. What it leaves out is the interactive machinery: no undo
checkpoints, and no one to answer an ask (below). Extensions that fail to load are reported on
stderr and skipped. Plain mode prints the final assistant message to stdout and everything else
to stderr. `--json` prints one JSON object per line to stdout and nothing else.

### Exit codes

| code | class | when |
|---:|---|---|
| 0 | `completed` | the turn reached `turn.completed`. Content that reports inability is still 0: exit codes describe the harness, never the model's self-report. |
| 1 | `failed` | the turn ended in `engine.error`: provider failure after retries, tool-loop abort, internal error. |
| 2 | `usage` | bad invocation: no prompt, unknown command, preset, or `--workspace` slug, or `panes` / `chat` / bare `keywork` without a terminal. |
| 3 | `unresolved` | inference resolution failed. The IR-18 `code` (`unconfigured` · `ambiguous` · `unknown-provider` · `unknown-model` · `disabled-provider` · `unavailable-credential` · `unsupported-protocol` · `missing-capability` · `insecure-endpoint`) rides in the payload. |
| 4 | `denied` | a tool call needed an approval nobody could give. The run stops right after that refused call with no further model call (any later calls in the same reply are settled as skipped); stderr names the tool and the fix, or says there isn't one. |
| 130 | `interrupted` | SIGINT or SIGTERM arrived mid-turn. The agent was interrupted and orphaned tool calls were settled; the session was persisted only when `--session-dir` was given (the `run.finished` line carries `saved`). |

### Permissions without a person

A headless run has no one to ask, so any tool call the active policy would *ask* about is
refused and recorded as a `gate.permission` with `gate: "headless"`. The bus also carries a
`gate.ask` for that call, but `--json` leaves it out: the refusal follows at once, so the
decision line already says everything. (Under `keywork serve` the same ask waits for a client
to answer through `POST /asks/{callId}`.) Your configured preset
still applies (`careful` · `standard` · `open`). A `sandbox` mode the host can't enforce
(103 E8) is the same kind of refusal: stderr says why before the turn starts, every command
returns that reason, and the run records a denied `gate.permission` for the tool `unconfined`
and exits 4. It doesn't stop at that call, since the model already has the reason in hand. To
let a script mutate, say so for that run:

```sh
keywork run "fix the failing tests" --preset open --json
```

`--preset` is run-scoped and never persisted. Explicit `deny` rules are not asks: a policy
denial is a normal refused result and the run can still exit 0.

A bash command with a redirect, `$`, a backtick or parentheses always asks: opaque parts never
ride an allow, so no preset or allow rule covers them
([`backlog/117-influence-sweep.md`](backlog/117-influence-sweep.md) SW15). A headless run
refuses one even under `--preset open`, and stderr says why. stderr suggests
`--preset open` only when that preset allows every refused call (`read`, `write`, `edit` and
plain `bash`); for any other tool it names the permission rule that would allow it.

A child the model starts with `delegate` runs under the same rule
([`backlog/120-subagents.md`](backlog/120-subagents.md)): its asks are refused with
`gate: "headless"`, the child stops at the first one, the parent stops right after the
`delegate` result, and the run exits 4 with the child's refused calls in `refused`. Without
`--json`, stderr names each child the run started (`keywork run: child 6f1c2d3e · count the
files · completed`).

### The `--json` stream

Every line is a JSON object with a `type`. A bound run opens with `run.started`; every
invocation ends with exactly one `run.finished` carrying `outcome` and `exitCode`.

| event | payload |
|---|---|
| `run.started` | `cwd`, `provider`, `model` (string or `null`), `session` (id or `null` without `--session-dir`) |
| `turn.started` | `userText` |
| `turn.delta` | `delta`: `{type:"text", text}` · `{type:"tool-call", call}` · `{type:"redacted-thinking", part}` · `{type:"done", usage}` |
| `tool.started` | `call` (`callId`, `name`, `arguments`) |
| `tool.output` | `chunk`, optional `callId` |
| `tool.finished` | `callId`, `output`, `isError` |
| `gate.permission` | `decision`: `tool`, `callId`, `verdict` (`granted` · `denied`), `gate` (`policy` · `default` · `user` · `headless`) |
| `context.injected` | `injection`: `source` (`project-instructions` · `memory-bootstrap` · `memory-recall` · `skill` · `subagent`), optional `id`, `scope` |
| `child.started` | `callId` of the `delegate` call, `sessionId` (absent without `--session-dir`), `title`, optional `bot` |
| `child.finished` | `callId`, `sessionId`, `outcome` (`completed` · `interrupted` · `failed` · `denied`), `usage`, optional `costNanos` and `refused` |
| `turn.completed` | `message`, `usage`. This `usage` covers the last model call only. A turn that ran tools made one call per step, so read the run's total from `run.finished` |
| `turn.interrupted` | `message` |
| `engine.error` | `message` |
| `run.finished` | `outcome`, `exitCode`, plus `message` (completed · denied · interrupted), `saved` (interrupted: whether `--session-dir` kept the partial run), `refused` (denied: `[{tool, callId}]`, a child's refusals included), `error` (failed · usage), or `failure` (unresolved: the typed IR-18 object plus the `nextAction` a person would be told); `usage` whenever the run started (every outcome but usage · unresolved): the run's total token counts summed over every model call it made, each child's included, with `costUsd` when the provider metered it; `children` (`[{callId, sessionId, title, bot, outcome, refused}]`) whenever the run started any |

Bus events ride under their bus names with their bus payloads, so a CI script reads the
same events a pane does. The same events land in the session JSONL as Pi-compatible
`custom` entries (`permission_decision`, `context_injection`, …), so replay, the sessions
tree, and the stream agree.

Example (`completed`):

```jsonl
{"type":"run.started","cwd":"/work","provider":"openrouter","model":"qwen/qwen3","session":null}
{"type":"turn.started","userText":"hi"}
{"type":"turn.delta","delta":{"type":"text","text":"all done"}}
{"type":"turn.delta","delta":{"type":"done","usage":{"inputTokens":12,"outputTokens":3}}}
{"type":"turn.completed","message":{"role":"assistant","parts":[{"type":"text","text":"all done"}]},"usage":{"inputTokens":12,"outputTokens":3}}
{"type":"run.finished","outcome":"completed","exitCode":0,"message":"all done","usage":{"inputTokens":12,"outputTokens":3}}
```

## Previewing history before a program switch

A program still working on an earlier turn can take new words directly only
when the program, requested model and remembered session still match. If any
of them differ, the new turn fails without steering or stopping the earlier
work. Check the conversation before trying again. The failed turn remains in
the log and can be part of the history a later request carries.

Run `keywork sessions handoff <id>` with an ID or a unique prefix from
`keywork sessions list`. It shows the history section this copy of Keywork would
give a fresh agent program from the saved branch. A successful resume sends no
retelling. Instructions, notes and the next prompt travel separately.

The command reads local session files without opening a program or changing the
session. Use `--workspace <slug>` or `--session-dir <dir>` to select the saved
sessions. An unfinished turn or a damaged log can prevent a preview. A live branch
or another engine version may differ. Run the command again after a change.

`--json` returns `{ sessionId, leafId, version, retelling }`. The decoded
`retelling` is the exact history text, or `null` when there is none. Terminal
output shows control characters as escapes. Treat either form as private since
filenames, messages and summaries can carry sensitive information.

## Prompts from outside, through `keywork serve`

`keywork run` takes its one prompt from argv and nothing changes there. A tool that wants to
hand prompts to a live session (a voice assistant, another LLM window) talks to `keywork
serve` instead: `POST /sessions/{id}/inject` with `{ "text": "...", "client": "wispr-flow" }`
and the bearer token from the ticket file. The prompt runs exactly like a typed one. On an idle
session it starts a turn and the answer is `202 { "queued": false }`; behind a running turn it
waits at the back of the queue (`"queued": true`) and starts when that turn ends, never
steering it. `turn.started` and `queue.changed` carry `origin: { "kind": "external", "client" }`,
so every client watching `/events` can tell where it came from. The turn answers to the same
permission policy and ask queue as any other, and a memory note it proposes is staged with
provenance `untrusted`. A missing or wrong token is a bodiless 401 and nothing runs; a body
without `text` or a `client` matching `[A-Za-z0-9._-]{1,64}` is a 400; an unknown session is a
404.

## Without a terminal

`keywork` decides by whether both stdin and stdout are TTYs. The table is
`withoutTerminal` in `packages/cli/src/dispatch.ts`.

| command | without a terminal |
|---|---|
| `keywork` (bare) | refused, exit 2: no command given and no terminal attached |
| `panes` | refused, exit 2: panes needs a terminal |
| `chat` | refused, exit 2: chat needs a terminal |
| `run` | runs; `--json` streams one event per line |
| `sessions` | runs; fork cleanup confirmations are skipped, never assumed |
| `connect` / `setup` | runs; answers are read line by line from stdin |
| `init` / `link` | runs; confirmations are skipped, never assumed |
| `trust` / `untrust` / `doctor` / `help` / `--version` | run |
