# keywork event vocabulary (v1)

The engine emits typed events on an in-process bus (`packages/engine/src/bus.ts`,
`EngineEvents`). The TUI subscribes in process; `keywork serve` streams the same events over
SSE (`packages/server/src/events.ts`, `sse.ts`). Names are API: a new event gets a section
here in the same change that adds it to `EngineEvents`, and `packages/engine/src/bus.test.ts`
fails when the two drift. Vision D7 is the decision behind the shape.

## Envelope

In process, a listener receives the bare payload for the type it subscribed to. The server
stamps each payload into an envelope before it leaves the process:

```json
{ "id": 42, "ts": "2026-09-06T12:00:00.000Z", "sessionId": "…", "type": "turn.delta", "payload": { } }
```

| Field | Meaning |
|---|---|
| `id` | Monotonic per server process, starting at 1. The SSE `id:` line carries the same number. |
| `ts` | ISO 8601 time the envelope was stamped. |
| `sessionId` | The session whose bus produced the event. |
| `type` | One of the event names below. |
| `payload` | The event's fields, exactly as emitted, with one translation (see `engine.error`). |

Every payload may also carry `replay: true`. Replayed events are re-emissions of stored
history when a session is opened or resumed (`packages/engine/src/session/replay.ts`,
`journal.ts`); a consumer that paints the transcript treats them as the past, and a consumer
that reacts to live activity ignores them.

## What the contract promises

The HTTP routes in `GET /doc` and the envelopes on `GET /events` are one contract, and it has
a version of its own, separate from the keywork release. `info.version` in `/doc` is the
release (`packages/cli/package.json`, or the build-time version in a release binary).
`info.x-keywork-contract` is the contract version, `major.minor`, and the same string rides
`/doc` as the `x-keywork-contract` response header so a client can read it before parsing
anything. The current value lives in `packages/server/src/contract.ts`.

Since contract 1.31, authenticated `POST /models/refresh` reloads saved model connections
and configuration and returns the `GET /models` inventory. It accepts no request body.
Refresh does not grant workspace trust, restart the service, or change an already-bound
conversation. Clients use the returned inherited model to finish setup; an inventory
reading does not establish that a model has answered. A host without refresh support
returns 503; older contracts may return 404.

Since contract 1.46, two authenticated routes do what `keywork connect` does, so a client needs
no terminal to connect a model. `POST /models/connections` takes `{ target, name?, endpoint?,
key?, insecureTransport? }`: a provider it offers by key (`openrouter`, `openai`, `anthropic`), a
local server preset, or `custom`, an OpenAI-compatible address, with a name and address only where
the command lets the keeper change them. An optional key is kept where keywork keeps provider keys
(the system credential store unless `secretStore` is `plaintext`) and never appears in an answer,
an error, an event or a log. The command's checks run before anything is saved: the name and
address (plain `http` beyond this machine and the tailnet needs `insecureTransport: true`), a key
the provider needs, its key check and its model list; a refusal is `422` with `{ error, refused,
field? }` (`refused` is `target`, `draft`, `plain-http` or `verification`). `field` is `name`,
`endpoint` or `key` when the refusal concerns that one input, so a client can place it without
reading `error`: `name` for a missing, malformed, fixed or built-in name, `endpoint` for a missing,
malformed or fixed address, plain http, and an address the keeper gave that did not answer or
answered 404 for its list, `key` for a needed key nobody gave and a 401 or 403; it is absent when
no one input is at fault. Once saved, the server reloads its
connections, fires `models.changed` with `reason: connections` as it does for a connection the
command saved, and asks each connected local model whose tool calls are unknown, as
`POST /models/refresh` does. The answer names the connection, the `choices` that can be the
starting model (only models that take text and give text), the models whose list says they
`cannotTalk`, the `starting` model with `detail` when there is none, and the refreshed inventory.
`PUT /models/starting` takes `{ model, previous? }` and writes `model` to keywork.json after the
same check the command makes, `422` when it cannot be the starting model and `409` when the
starting model is no longer `previous`. Neither route changes a conversation already open. An
older host answers both with 404, a host that cannot connect models with 503.

Host-wide model inventory may also report `conversation`: `{ provider, model, mode }`,
where `mode` is `chat` or `tools`, or a refusal with `refused` and `detail`. A smaller model
can serve a basic creature conversation in `chat` mode: the engine removes tools from
requests and refuses returned tool calls. The existing `strong` and `loop` classes still
gate project and autonomous work. License checks and explicit provider choice apply in
both modes. Older hosts omit this field; clients keep their existing strong-model path.
When a selected loopback model has enough measured context but unverified tool support,
`conversation.projectCheck` supplies its exact `{ endpoint, model }`. A client may offer
an explicit short `POST /models/probe` with `behaviour: true, refresh: true`, then refresh
inventory to establish project eligibility. The port scan never runs this check on its own; a
connected model whose tool calls are neither declared nor known is asked when `GET /models` or a
turn first needs it. What a probed server is, once recognized, is remembered for five minutes
whatever `refresh` says: until then a server known only by its `/v1/models` list is asked for that
list alone, and one an adapter knows is asked its own route first, so a client polling
`GET /models` sends no request that is sure to fail. A server that stops answering is forgotten
at once.

A local connection whose server has no adapter (known only by `/v1/models`, or one that says it
is vLLM or SGLang) is read from its model list: `context_length` or vLLM's `max_model_len` fills
`contextAllocated`, `architecture.input_modalities` and `output_modalities` what it takes and
gives (a model that does not both take and give text is never offered for conversation and
never asked for its tool calls, and `GET /models` names `modalities`, not `tools`, as what it
misses for `strong` and `loop`), and a `supported_parameters` without `tools` says it takes
none. Its tool check is one request with room to think (1,024 tokens, five minutes for a model
that may still be loading) and has three answers: it calls
tools, it cannot (it answered in words, or refused the tools field), or the check could not
tell (it ran out of room, gave no answer in time, or its server answered an error). Only the
first two are kept; a model that could not tell keeps `tools` unknown with a reason that says
why, is asked again after a minute, and talks in `chat` mode meanwhile. While a check runs, the
model's `health.detail` and the conversation's `detail` say it is being asked; `GET /models`
waits at most five seconds for it and fires `models.changed` when it ends. A turn on such a
server, as on Ollama, llama-server and LM Studio, stops after three minutes without a first
token, five minutes of silence or eighteen minutes in all, says why in one sentence, and is
retried only before anything reached the creature. Its usage row carries the time to first
token, total time, tokens a second, the served model and a `local_estimate` cost, and the
model's measured speed fills `decodeTokensPerSecond`. A server's error page or error body never
reaches the keeper raw: the turn fails with one sentence naming what was asked, the server's
few words and what to do, and the whole reply goes to the serve log (`keywork serve:` lines).
A cloud model's reply, and one from a server the engine has no adapter for, stops after three
minutes in which nothing at all came back or five minutes of silence partway; any bytes count,
so a provider's keepalive pings keep a long think alive. It says why in one sentence and is
retried only before anything reached the creature. Its usage row carries the time to first
token, total time and tokens a second. A reply cut short by a stop or a failure still counts
what its provider had reported for it by then, in the session's cost and the usage rows;
Anthropic reports a reply's input at its start, other providers only at its end.

Since contract 1.47 a window can show the keeper's work and the plans he already pays for, and put
work on them. `GET /jobs` lists every conversation of a home, those in its bound projects included,
and `jobs.changed` says when to read it again. A creature's project thread can be started on a
`model` and an `effort`; a model the project cannot use is refused with `422` and
`code: "unusable-model"` before any thread is made, and a thread put on a model that has since gone
fails its turns in a sentence until another is chosen, never moving to the server's own model.
`GET /permissions` names the `preset` in force. `GET /models` lists `agents`. An ask can carry
`questions` and take `answers`. A turn a plan covered is marked `billed: "plan"` and never priced.

An agent program that works for a creature keeps its own tools and its own way of asking. It follows
the keeper's settings for it, or the `mode` he gave the conversation (`mode` on the thread call,
`POST /sessions/{id}/mode`, one of `agents[].modes`), and the engine adds no question of its own. What
the program asks reaches him as an ask with `rule: "outside"`, the program's `reason` and the answers
it takes as `choices`; `POST /asks/{callId}` takes the one he picked as `choice`. A step it did not ask
about is recorded by the gate `outside`. A rule of his that denies, and a bot's
`tools`, still refuse.

An agent program can go on by itself when something it left running is done. The engine opens a turn
for that, with the program's own line about what finished as its text and `origin.kind` `program`, so
that its words, its steps and its requests reach the keeper as they happen. When a message of his is
already on its way, the program's work is part of that turn instead.

What that means for a client or an engine that is not on 1.47:

- **A client built for an older 1.x** attaches and keeps working; every field and event above is one
  it can ignore. An ask with `questions` looks to it like any other: declining works, and granting
  without `answers` is refused with `400` and a sentence while the ask stays open, so nothing is
  answered for the keeper. An ask with `choices` works with a `verdict` alone: granting is the
  program's plain allow, once, and declining its plain decline. Its `rules` are empty, so `session`
  and `workspace` are refused for it as they are for a `write`. A decision by the gate `outside` had
  no `gate.ask` before it and is always granted. A session a plan covered has no `costNanos`, like any
  session without a known price.
- **A client built for 1.47 on an older engine** gets `404` from `GET /jobs` and reads `GET /sessions`
  on each server instead. `agents` and `preset` are absent, asks carry no `questions` and no
  `choices`, `POST /sessions/{id}/mode` is a `404`, and `model`, `effort` or `mode` on the thread call
  is a `400`, so it reads the contract version first and leaves them out.
- **A home and its projects** read each other only on the same release, as before. While one has been
  updated and the other still runs the old one, the project is listed with `answering: false`.
- **Going back to an older engine** needs no step first: no file was migrated and none is unreadable
  to it. It ignores what it does not know, which shows in four places. A question still open is
  offered as a plain yes or no, and allowing it tells the creature it was allowed without telling it
  the answer, so answer open questions before going back, or decline them after. A session's past
  turns that a plan covered are priced as if paid for by the token where their model has a known
  price. A decision by the gate `outside` is exported as `by: "rule"`. The `mode` of a conversation is
  not read, and no program works there for it to matter. A creature or a thread put on
  an agent program's model finds no such provider: a creature's turns fail in a sentence until
  another model is chosen, and a project thread moves to the server's own model with a line in the
  serve log, so put such threads on another model before going back. `project-jobs.json` in the
  home's workspace state is what bound projects last answered; only 1.47 reads it, and deleting it
  loses nothing a project cannot answer again.

Since contract 1.48 the keeper can send pictures with his words. `POST /sessions/{id}/prompt` and
`POST /creatures/{slug}/projects/{project}/threads` take `images`: at most 8, each `{ mediaType,
data }` with `mediaType` one of `image/png`, `image/jpeg`, `image/gif` or `image/webp` and `data` the
picture's bytes in base64 with no `data:` prefix, at most 5 MiB once decoded and really a picture of
that kind. `text` may be empty only beside at least one picture. A body that breaks one of these is
refused with `400` and one sentence naming the picture and what is wrong with it. The pictures go to
the model with the words: to an agent program in the message it is given, when a turn starts and
when a message steers one under way, and to any other model as image parts of the user message. A
message that waits in the queue keeps its pictures until its turn.

A model that takes no pictures (one declared text-only, or not declared at all) refuses a message
that carries some before anything is queued or set aside: `422` with a sentence naming the model, as
`{ error, refused: "images" }` for a prompt and `{ error, code: "unusable-images" }` for a thread,
which then makes no thread. A conversation that already holds pictures keeps working on such a
model. In what that model is sent, each earlier picture is left out and the line `[A picture was
here. This model cannot see pictures.]` stands in its place; the log is not changed, so a model that
takes pictures is sent them again.

A reader is never sent a picture's bytes with a message. Wherever a message is told (`messages` of
`GET /sessions/{id}`, `message` entries of `GET /sessions/{id}/entries`), each picture is `{ type:
"image", mediaType, bytes, id }`: `bytes` is its size once decoded and `id` names it within its
session. `turn.started`, each prompt in `queue.changed` and the `202` of a prompt carry the same
shape under `images` when there are pictures, and nothing when there are none.
`GET /sessions/{id}/images/{imageId}` answers the picture itself: its bytes as the body and its
`mediaType` as `content-type`. The same picture sent twice in a session has one `id`.

Each picture is kept once for its session, as a file in a folder of that session's own beside its
log (`<log name>.pictures/<id>.<kind>`, the `id` made from the picture's bytes), and the log keeps
the message with the reference `{ type: "image", mediaType, bytes, id }`. Nothing else keeps one:
no event, no log line. A picture is read from its file when a model is to be sent it and let go
after. A compaction summary, what a memory flush keeps and the retelling an agent program is given
when its own conversation is gone are words only, and a program whose conversation is begun anew is
not sent the earlier pictures again. A log that an earlier engine wrote with a picture inline, as
`{ type: "image", mediaType, data }`, still reads and works, and is left as it is.

When Keywork starts a fresh conversation in an agent program, including after a switch or a
failed lookup of its old conversation, it may send a short retelling before the new words.
Resuming an existing program conversation sends no retelling. The retelling follows the active
branch and its context edits. Compaction and branch summaries are marked as summaries. The
verbatim skill appendix and recorded memory flush exchanges are left out.

Tool steps carry outcomes and tool names. A short plain filename for a read, write or edit,
or a simple build, test or check command, can follow the name. Other arguments and tool
output stay out of the step. If a batch is too long to fit, the retelling counts outcomes
and gives whole steps with problems first. Older history can fall out altogether. This is
not a redaction of the conversation. Filenames and ordinary words can be sensitive, and a
summary can still mention something later removed from its source.

The files follow the conversation. A branch (`POST /sessions/{id}/fork`) gets its own copy of the
pictures on its path. Forgetting or rewriting a message (`POST /sessions/{id}/forget`) takes its
pictures out of the log for good, and removes each one's file unless another message of the session
holds the same picture; its words stay as the transcript's record, and a message that held nothing
but pictures keeps one line saying so. A removed session's picture folder goes where its log goes:
into the trash, back on a restore, and away for good when it is discarded. An export embeds them.
When a picture's file is missing or cut short, the conversation goes on: the messages still tell
the reference, `GET /sessions/{id}/images/{imageId}` answers `404` with a sentence, and a model is
sent the line `[A picture was here. Its file is missing.]` in its place. An agent program keeps
its own history of the conversation, which holds what it was sent and is not the engine's to change.

Since contract 1.48 an agent program is also left more to itself. Codex is sent an `effort` only
when the keeper chose one its model takes. With none chosen the turn carries none and Codex works at
the effort its own settings give, as Claude does; `startingEffort` tells what that is and is never
sent. A request of Codex to change files that it did not describe first reaches the keeper as an ask
for the tool `file_change`, with the request's `reason`, the folder it wants to write under as
`arguments.root` when it names one, and Codex's own answers as `choices`. A conversation that
carries a mode its program does not have goes on in the mode it is in: nothing is changed, no turn
fails, and an `extension.notice` names the mode once for as long as the program stays up.

A turn that a limit of the keeper's plan stopped fails with an `engine.error` whose `error.name` is
`LimitReachedError`. Its message keeps the program's own words and ends, when the program or its
plan reading says so, with `That limit (<window>) starts again at <yyyy-mm-dd hh:mm zone>` in the
time zone of the engine's machine. The case is known by the program's own mark and never by its
words: `codexErrorInfo: "usageLimitExceeded"` on Codex's failed turn, and `error: "rate_limit"` on
Claude's reply while a plan pays. Claude names the window and the time itself; for Codex they are
read from `agents[].plan`, which is read once more when it shows no full window. Nothing waits and
nothing is tried again.

Use is called covered by a plan only when its program says so. Codex's is `billed: "plan"` when its
account is signed in with ChatGPT on a plan that does not charge by use, carries no `billed` when it
is signed in with a key or through a cloud provider, and is `billed: "unknown"` when the account
does not say. Use marked `"unknown"` is never priced, not even at list rates:
`GET /sessions/{id}/cost` counts its turns in `rollup.unpricedTurns` and, of those, in
`rollup.unknownBillingTurns`, and `basis` says how many turns were paid in a way their program did
not say.

What that means for a client or an engine that is not on 1.48:

- **A client built for an older 1.x** attaches and keeps working. `images` on `turn.started` and on a
  queued prompt are fields it can ignore. A picture in a message has `bytes` and `id` where it had
  `data`, so a client that drew pictures from `data` draws none until it asks for them by `id`.
  Use marked `billed: "unknown"` looks to it like use no plan covered and nobody priced: it counts
  among the unpriced turns and the session has no `costNanos`. An ask for `file_change` is an ask
  like any other.
- **A client built for 1.48 on an older engine** reads the contract version first and sends no
  pictures there: `images` on a prompt is ignored and the words are sent alone, a prompt of pictures
  alone is a `400`, `images` on the thread call is a `400`, and
  `GET /sessions/{id}/images/{imageId}` is a `404`. A picture the terminal pasted reads there as
  `{ type: "image", mediaType, data }` with its bytes in `data`.
- **Going back to an older engine** is safe for every conversation that holds no picture sent
  through 1.48, and for pictures the older terminal pasted, which stay inline. A conversation that
  holds a picture kept as a file opens there and reads, but the older engine takes the reference
  for a picture with no bytes: every turn of that conversation fails (a model that takes pictures
  refuses the request, one that takes none is refused by the engine) until the message is forgotten
  there. The picture folders are left alone by an older engine: it neither reads nor removes them,
  so a session removed there leaves its folder behind.

Since contract 1.49 the engine says two things about words sent into running work. A turn that
ended only to make way for a steered prompt says so: its `turn.interrupted` carries
`madeWay: true`, and so does its mark in `outcomes` of `GET /sessions/{id}`, kept with the turn so
that it reads the same after a restart. `GET /sessions/{id}` also carries `queued`, the prompts
waiting behind the running turn as the latest `queue.changed` told them, on every session that is
open in the server.

What that means for a client or an engine that is not on 1.49:

- **A client built for an older 1.x** attaches and keeps working: both are fields it can ignore,
  and a turn that made way still ends with `turn.interrupted` and the outcome `interrupted`.
- **A client built for 1.49 on an older engine** finds neither. A turn a steer ended reads there
  like one that was stopped, and what waits behind a running turn is known only from the next
  `queue.changed`. No `queued` on a session with `live: true` is how a client tells such an engine.
- **Going back to an older engine** needs no step first: `madeWay` in a turn's `turn_facts` is a
  field it does not read, so that turn reads as interrupted there.

Within a major, changes are additive. A route, an operation id, a response field or an event
name that exists in `1.x` keeps existing and keeps its meaning through every later `1.y`.
A payload field documented here keeps its name and type. New routes, new optional fields and
new event names can arrive in a minor and a client treats unknown ones as noise. The fields
that make up the envelope (`id`, `ts`, `sessionId`, `type`, `payload`) and the SSE framing
below never change within a major.

A route whose handler fails in a way the server does not answer as a refusal answers `500` with
`{ error }`, `internal fault: ` followed by the error's message (never a stack), and the server
writes the route and the error to its own log (`keywork serve:` lines on its standard error). A
failure after the answer has begun, such as a stream that breaks off, still ends the connection, and
is logged the same way. Every operation in `/doc` lists the `500`. Since contract 1.39; an older
server ended the connection without an answer, which some HTTP stacks deliver as an empty `200`.

A route or an event that is going away is marked first and removed later. In `/doc` the
operation carries `deprecated: true` and an `x-deprecated` note saying what replaces it and
which major removes it; the note is set on the route's row (`deprecated` in `RouteSpec`).
An event on its way out keeps firing with its section here marked the same way. The removal
itself lands in the next major, and the major bump is the only time a client has to change
anything to keep attaching.

A client checks the major at attach time, with `info.x-keywork-contract` or the header, and
refuses to proceed on a major it was not built for. keywork-app does exactly this.

Two fixtures hold the contract still: `packages/server/src/openapi-document.fixture.json`
is the whole `/doc` with a fixed version and workspace, and
`packages/server/src/event-shapes.fixture.json` is the wire shape of every event payload
(keys and types, with the `type` tag kept literal), one entry per event name.
`openapi.test.ts` and `event-contract.test.ts` fail on any difference, with a message naming
the way back: `bun run contract:fixtures` regenerates both. The diff of a regenerated fixture
is the review surface for a contract change: a removed key or a renamed operation in that
diff means a major bump, an added one means a minor bump, and either goes in
`packages/server/src/contract.ts` in the same change. Any change to either fixture needs
one of the two, with a single exception: a reworded `summary` or `description` string in
the OpenAPI document is documentation, so it needs no bump. Every key in the event shapes
is contract, a payload field named `summary` included. `bun run check:contract` holds the
rule. It compares both fixtures and `contractVersion` with `HEAD` (CI passes the commit
before the change), and fails when a fixture moved but the version didn't move forward.
Which of the two bumps a diff needs stays the reviewer's call.

## Turn lifecycle

A prompt produces this sequence on the bus:

```
turn.started
  turn.delta*                       streamed text, thinking and tool calls
  (tool.started tool.output* tool.finished)*   one group per tool call, in order
  turn.delta*                       the next assistant message, when tools ran
turn.completed | turn.interrupted
queue.changed                       whenever the pending prompt list changes
```

When a provider call fails before it streams anything and the failure is transient, the
retrying provider sleeps and tries again; each sleep shows on the bus as `turn.waiting` and
each next attempt as `turn.resumed`, both before the turn's first `turn.delta` of that call.

`engine.error` can appear anywhere and does not end the sequence by itself; a failed turn
emits `engine.error` and then nothing else for that turn.

### turn.started

Fires when a prompt begins its turn, after the user message joins the context.

| Field | Type | Meaning |
|---|---|---|
| `userText` | `string` | The prompt text. |
| `entryId` | `string`, optional | The id of the prompt's session entry: present on replay of a stored user message, and live under `keywork serve`, which writes the entry before the event fires (since contract 1.7). A host that keeps no session log leaves it out. |
| `images` | `ImageReference[]`, optional | The pictures sent with the prompt, each `{ type: "image", mediaType, bytes, id }` and never its bytes: `bytes` is the picture's size once decoded, and `GET /sessions/{id}/images/{imageId}` answers the picture by `id`. Absent when the prompt carries none (since contract 1.48). |
| `origin` | `PromptOrigin`, optional | `{ kind: "external", client }` when the prompt came through `POST /sessions/{id}/inject` on `keywork serve`; `{ kind: "creature", creature, thread }` when it is the one-line summary a creature's finished thread sent to the creature's conversation (`thread` is that session's id; since contract 1.8); `{ kind: "keeper" }` when it is the keeper's own words sent from the home to a creature's thread in a bound project (since contract 1.41; it was `external` with a `creature-<uuid>` client); `{ kind: "answer", callId, tool, verdict, reason?, note?, answers? }` when it is the keeper's answer to a question that waited through a stop, carried to the turn that moves the work on: `callId` and `tool` name the call asked about, `verdict` is `granted` (always once) or `denied`, with the denial's `reason` and the keeper's `note` when given, and `answers` when the request carried `questions` (since contract 1.47), so a client draws `you allowed it once` from these fields and never the text the creature was told (since contract 1.41); `{ kind: "reach", host, sends }` when it is the follow-on turn a sealed creature gets when the keeper lets its workshop reach a host it was refused (a `gates-valid` question of `GET /creatures/{slug}/promises`): `sends` is `true` when he let it send there and `false` when he let it read from there, so a client draws `you let it read from <host>` from these fields and never the line the creature was told; the frame written just before the prompt carries the same origin, and the turn's delivery is titled by the request the creature was working on when the host was refused (since contract 1.42); `{ kind: "program", agent }` when an agent program (`claude`) went on by itself because something it had left running was done: nobody said the text, which is the program's own line about what finished (`Background command "bun test" completed (exit code 0)`), the frame written just before the prompt carries the same origin, and the turn's delivery is titled by the request it belongs to (since contract 1.47); absent for a typed prompt. |

On replay, a compaction or branch summary also fires `turn.started` with the summary as
`userText`, so the transcript shows where history was folded. A memory flush never fires it:
the flush is not a prompt (see [Memory flush entries](#memory-flush-entries)).

Under `keywork serve` the prompt's `message` entry is written to the session log as the turn
starts, before `turn.started` fires and stamped with that moment, so the event carries its id
and the entry comes before the asks, decisions and injections the turn journals. Since contract 1.41 each of the turn's other messages is written as it happens (an assistant message once it has streamed whole and before any call it makes is ruled on, a tool result as soon as its tool returns and before the next call is ruled on), a `turn_progress` entry records the turn opening and its first change, and a `turn_facts` entry closes it
(see [Turn facts and journal-only entries](#turn-facts-and-journal-only-entries)). Since
contract 1.6; a log written earlier carries the prompt at settle time, after its turn's
journal entries.

### turn.delta

Fires once per streamed provider delta.

| Field | Type | Meaning |
|---|---|---|
| `delta` | `TurnDelta` | One of the shapes below. |

`TurnDelta` is a tagged union on `type`:

| `type` | Fields | Meaning |
|---|---|---|
| `text` | `text` | A run of assistant text. |
| `visible-thinking` | `text` | A run of thinking the model chose to show. |
| `redacted-thinking` | `part` | An opaque thinking block the provider kept sealed. |
| `tool-call` | `call` | A complete tool call (`ToolCallPart`: `callId`, `name`, `arguments`). |
| `progress` | `text` | A line of provider progress that is not part of the message (a provider's thinking summary while it works). Not stored and not replayed. |
| `done` | `usage` | The provider closed the stream; `usage` is the turn's token counts, with an optional `responseId` and `cacheMiss` (`{ cause, missedTokens? }`) from the provider. |

Replay re-emits the `text`, `visible-thinking` and `tool-call` parts of each stored
assistant message and never a `done`.

The local and general OpenAI-compatible Chat Completions adapters check a reply's entire
tool batch before emitting its first `tool-call`. A successful finish (`tool_calls`, `stop`
or `function_call`) is sufficient. A server that omits the finish reason can close with
`[DONE]`. A bare disconnect, an output limit (`length`), a filter, an error on the choice
or a damaged tool request fails the batch, even when an earlier call has complete arguments.
If a call declares a type, it must be `function`. A usage report alone cannot finish a tool batch.

In that case the turn reports `engine.error`. No call from that reply reaches the gate or
the session history. Text already shown and reported token counts survive, and the next
prompt can continue without an unmatched tool result. Tools from earlier replies in the
same turn may already have run.

### turn.completed

Fires when an assistant message ends with no tool calls to run.

| Field | Type | Meaning |
|---|---|---|
| `message` | `Message` | The final assistant message (`role`, `parts`). |
| `usage` | `Usage` | `inputTokens`, `outputTokens`, optional `cacheCreationInputTokens`, `cacheReadInputTokens`, `costUsd`, and `billed`: `"plan"` when a plan the keeper already pays for covered these tokens (since contract 1.47). Such usage is never priced, whatever its model: not in a session's cost, a report, or a chore's dollar budget. Reports count its tokens instead. `"unknown"` (since contract 1.48) when the agent program that did the work did not say how it is paid; that is never priced either, and counts as a turn without a price. |
| `delivery` | `string \| null`, optional | Whether this turn made a delivery to the storehouse (see `creature.deliveries`): the delivery's id when it did, `null` when it did not. Under `keywork serve` it is on every live turn of a creature's own conversation, of one of its threads and of a creature's thread in a bound project (on that project's server; the home shelves it under the same id). Only work is a delivery: a turn delivers when it changed files (or, where the server cannot see which files changed, ran a tool that writes), and a thread of its own the creature sent away to do work also delivers when it first finishes; a plain reply never delivers, at home or in a project, and a ledger entry's short conversation is always `null` (since contract 1.41; a project thread's every finished turn delivered before). A turn that carries on one the engine stopped in (an `answer` origin) lists the files of both. The delivery is recorded, and its `creature.deliveries` fires, before this event. The turn's own record in the session log keeps it (`turn_facts`), so a replay carries it exactly as the live event did, and `GET /sessions/{id}` gives it on the turn's `outcomes` mark for a client that replays from there; a delivery that has since folded out of the storehouse still counts. Absent on a chore run's turn, whose delivery the run decides (`routine.finished` with `run.delivery: "delivered"`, followed at once by `creature.deliveries`), on any session of no creature, on a turn completed before contract 1.41, and from a host that keeps no storehouse. Since contract 1.41. |

### turn.interrupted

Fires when a turn ends early: the user interrupts it, the abort route is called, or a steered
prompt arrives and the turn makes way for it. The partial assistant message is kept in history
and any tool calls it made without results are settled as errors.

When a turn stops during thinking, the next Chat Completions request keeps that
assistant turn between the two prompts. With no reply text or tool call, it sends
`content: ""` so the server receives a complete message. The displayed thinking
stays out of the request. A tool call alone still needs no text.

| Field | Type | Meaning |
|---|---|---|
| `message` | `Message` | The partial assistant message. |
| `madeWay` | `true`, optional | The turn ended only to make way for words sent into the work (`POST /sessions/{id}/prompt` with `behavior: "steer"` or `"now"`), and nobody stopped it. An agent program is not interrupted then: the turn ends at the program's next quiet moment, the program goes on, and the steered prompt's turn hands it the words. A turn the engine works itself is cut short for them, and its unfinished reply and tool calls are kept as on any interruption. Absent when the turn was stopped, aborted for any other reason or cut by a shutdown. A stop that lands before the turn's ending is told wins, whichever of the two came first: the turn is told without the mark. When the program's own turn ends before that quiet moment comes (it failed, it died, or it completed with calls still open), the turn ends as what the program ended as, failed or completed, and is not told as interrupted. Since contract 1.49; an older engine never sends it, so a steer and a stop look alike there. |

Under `keywork serve` the mark is kept with the turn (`madeWay` in its `turn_facts`), and
`GET /sessions/{id}` carries it on the turn's `outcomes` mark, so a transcript read again after
a restart tells the ending as the live event did.

### turn.waiting

Fires when the provider refused or failed a call before streaming anything, the failure is
transient (408, 429, 5xx, a dropped connection), and the turn sleeps before the next attempt.
The turn is still running: it is waiting on the provider, not thinking. Since contract 1.13.

| Field | Type | Meaning |
|---|---|---|
| `reason` | `"rate-limited" \| "overloaded" \| "unreachable"` | `rate-limited` for a 429, `overloaded` for a 408 or 5xx, `unreachable` when the connection failed. |
| `until` | `string` | ISO 8601 time the next attempt starts: the provider's `Retry-After` when it sent one, else the backoff. |
| `attempt` | `number` | The attempt that starts at `until`; the first call is attempt 1. |

An interrupt during the sleep ends the turn with `turn.interrupted` and no `turn.resumed`.

### turn.resumed

Fires when the sleep a `turn.waiting` announced ends and the next attempt starts. Since
contract 1.13.

| Field | Type | Meaning |
|---|---|---|
| `attempt` | `number` | The attempt now starting, the same number `turn.waiting` carried. |

### queue.changed

Fires whenever the list of prompts waiting behind the active turn changes.

| Field | Type | Meaning |
|---|---|---|
| `queued` | `QueuedPrompt[]` | Each `{ id, text, behavior, origin?, images? }`; `behavior` is `steer` or `queue`, and `origin` and `images` are the same as on `turn.started`. A waiting prompt's pictures are told here but cannot be asked for until its turn starts, and a prompt cancelled or set aside takes its pictures with it (`images` since contract 1.48). |

Steered prompts always come before queued ones. A thread's summary (a `creature` origin) runs
exactly like an injected prompt: it starts a turn when the conversation is idle and joins the
back of the queue when a turn is running, so thread updates never interleave with a running
answer, and any memory note such a turn proposes is staged with provenance `untrusted`, as for
`external`. Besides a prompt joining or leaving for its
turn, the list changes on `POST /sessions/{id}/queue/{itemId}/move` (a new order),
`DELETE /sessions/{id}/queue/{itemId}` (one prompt dropped) and a prompt sent with
`behavior: "now"` (every waiting prompt set aside, the terminal's ctrl+enter). The `id` here is
the `itemId` those routes take.

The event tells the list only as it changes. A client that opens a session later reads the same
list from `GET /sessions/{id}` as `queued`, each prompt exactly as the latest `queue.changed`
carried it: there on every session with `live: true`, empty when nothing waits, and left out of a
session that is not open in the server, which has no queue. Read with `asOf`, it is the list as of
that envelope, and a `queue.changed` with a later `id` replaces it. Since contract 1.49; an older
engine leaves `queued` out, and a client shows nothing waiting there until the list next changes.

## Tool lifecycle

`tool.started` fires before the gate decides, so a refused call still announces itself: the
sequence for a refusal is `tool.started`, then `gate.permission` with `verdict: "denied"`, then
`tool.finished` with `isError: true` carrying the refusal text. When the policy would ask and
a guard can answer, `gate.ask` fires between `tool.started` and the decision. The call is
also visible earlier on `turn.delta` as a `tool-call` delta.

### tool.started

Fires just before a tool executes.

| Field | Type | Meaning |
|---|---|---|
| `call` | `ToolCallPart` | `callId`, `name`, `arguments`. |

### tool.output

Fires for each chunk a running tool streams while it works (the shell tool, for one).

| Field | Type | Meaning |
|---|---|---|
| `chunk` | `string` | Raw output text. |
| `callId` | `string`, optional | The running call, when one is known. |

Never replayed: chunks are not stored.

### tool.finished

Fires when a tool returns or throws.

| Field | Type | Meaning |
|---|---|---|
| `callId` | `string` | Matches the `tool.started` call. |
| `output` | `string` | The result text, bounded to the tool output budget. |
| `isError` | `boolean` | True when the tool threw or was refused. |
| `spill` | `SpillReference`, optional | Present when the output was clipped: `{ id, bytes, elidedFrom, elidedTo }` names the spill file beside the session. Over `keywork serve`, `GET /sessions/{id}/spills/{spill.id}` reads it, by default exactly the clipped `[elidedFrom, elidedTo)`. |
| `exitCode` | `number`, optional | The exit code of the command a `bash` call ran, `0` included, so a client marks a failed command without reading `(exit code N)` out of `output`. Absent for every other tool, and for a command that never exited on its own (a timeout, an abort, a shell that died). The tool result in the session keeps it, so a replay carries it too. Since contract 1.32. |
| `fact` | `ToolFact`, optional | What the call did, in plain fields, for a call whose effect a client draws in words of its own. Today one kind: `{ kind: "temperament", manner, favourite }` when `arrange` took on a temperament, `manner` the one the creature is in now and `favourite` its favourite, so a client says `is brisk for now` (or `is back to eager, its favourite` when the two are the same) rather than `arranged them`. Absent when the call changed nothing. The tool result in the session keeps it, so a replay carries it too. Since contract 1.41. |

## Child sessions

The `delegate` tool hands a piece of work to a child session and waits for its answer
([`backlog/120-subagents.md`](backlog/120-subagents.md)). Both events ride the parent's bus,
inside the `delegate` call's `tool.started` / `tool.finished` pair, so their envelope carries
the parent's `sessionId`. While the child works, the same call streams one `tool.output` line
per child tool call (`read src/a.ts`, `needs you · bash git push`). The child's own turns stay
on its own bus and in its own session file under `<parent>.children/`. Never replayed: a
resumed transcript rebuilds its child rows from the `delegate` results, whose first line names
the child.

### child.started

Fires once the child session exists and before its first turn.

| Field | Type | Meaning |
|---|---|---|
| `callId` | `string` | The `delegate` call that spawned it. |
| `sessionId` | `string`, optional | The child's session id; absent when the parent session is not saved, so neither is the child. |
| `title` | `string` | The few words the model named the work with. |
| `bot` | `string`, optional | The bot the child runs as; absent when it runs as no bot. |

### child.finished

Fires when the child's turn has ended and its messages are saved, before the `delegate` result
reaches the parent.

| Field | Type | Meaning |
|---|---|---|
| `callId` | `string` | Matches `child.started`. |
| `sessionId` | `string`, optional | As on `child.started`. |
| `outcome` | `"completed" \| "interrupted" \| "failed" \| "denied"` | `denied` means the child stopped at a call no one could approve, which only happens where a refusal ends the run (`keywork run`). |
| `usage` | `Usage` | The child's token counts across its turn. |
| `costNanos` | `number`, optional | What the child cost in nano-dollars, present only when every one of its model calls was priced. |
| `refused` | `{ tool, callId }[]`, optional | The child's calls a headless gate refused, present only when there were any. |

Under `keywork serve`, from `child.started` to `child.finished` the child's own engine events
(`turn.started`, `turn.delta`, `tool.*`, `gate.*`, `turn.completed` and the rest) stream on
`/events` under the child's session id, so a console watching that id sees it work; the parent
keeps its `child.*` events and activity lines. While it runs, `GET /sessions/{id}` for the child
reads its running conversation (`live: true`, `messages` up to the prompt it is answering, the
reply arriving on the stream), and the verbs that would open it to drive it (prompt, model,
context, cost and the rest) answer as for a session not open here until `child.finished`;
after that it reads and opens from its saved log like any other session. Since contract 1.32.

## Gate and session state

### gate.ask

Fires when the active policy would ask about a tool call and a guard exists to answer. The
turn waits on the answer; over `keywork serve` a client answers with `POST /asks/{callId}`
and an unanswered ask times out as a headless denial (after seven days by default). Never fired when no guard can answer,
and never replayed. The session journal keeps each ask as a `permission_ask` entry holding
`{ tool, callId, rule, rules, change? }`, where `change` is `{ creates, linesBefore,
linesAfter }` from the preview; the arguments already ride the assistant message, and the
preview's text is never journaled ([`backlog/122`](backlog/122-tool-decision-evidence.md)). It keeps
the ask's `questions`, `reason` and `choices` too.

Treat `callId` as opaque. Local and OpenAI-compatible Chat Completions servers can omit
tool IDs or reuse them, even across simultaneous sessions. For these stateless adapters
`keywork serve` gives each new call a fresh nine-character alphanumeric ID before
`turn.delta`. That one ID follows the call through the journal, gate, tool result and
any restart. When sending history back to the model, the assistant's `tool_calls[].id`
and the result's `tool_call_id` both carry this ID. Existing history keeps its IDs.
Direct adapter users, OpenAI Responses, Bedrock, Anthropic and outside programs keep
their original ID handling. If a caller supplies an ID that is already waiting or
was answered recently, the queue refuses the new request and preserves the first
question's status.

Since contract 1.41 an unanswered ask outlives the engine stopping. The server keeps each one in
its workspace state until it is answered or lapses; a server that stops, or dies, ends the turn
(its call gets the result `not run yet: the engine stopped while this call waited...`, nothing of
it ran) and, when it starts again, the ask is back in `GET /asks` with `carried: true` and still
waiting on the creature's ledger, with no new `gate.ask`. Answered `once` (the only scope it
takes), the session gets a turn telling the creature the answer; when granted, that call with the
same arguments runs once without asking, recorded as `gate.permission` with `gate: "user"`,
`asked: true`, `scope: "once"` and no `gate.ask` before it. A carried answer writes its ratchet row
when it is given.

| Field | Type | Meaning |
|---|---|---|
| `ask` | `PermissionAsk` | `{ tool, callId, arguments, rule, rules, preview?, questions?, reason?, choices? }`. |

`rule` says why the gate is asking: `policy` (a configured rule says ask) or `default` (the
tool mutates and no rule covers it). `always` (since contract 1.38) is a call that acts on the
keeper's machine and so asks every time: a `show` of the `terminal` or `screen` pane. No rule,
preset, posture, quiet session, standing grant or promoted rule class decides it, its `rules` are
empty so a `session` or `workspace` answer remembers nothing, and with no one to ask it is refused.
A local agent's `show` of one over a creature's MCP server raises the same ask on the creature's
conversation, with `gate.ask` and `gate.permission` recorded there. A session left quiet (`POST /sessions/{id}/quiet`) raises
no ask for a call its quiet posture grants; see `gate.permission`.

`rule` can also be `trusted`: the trusted read posture allows a command but asks for its
write-capable form (`find … -delete`, `rg --pre`, `git log --output=…`). The posture allows a
command only while every operand stays inside the workspace and its read roots, by the same
rule the `read` tool confines paths (links resolved, `/c/…` drive paths read as Windows ones);
a command that names a path elsewhere (`..`, an absolute path, `~`, a glob or brace expansion
that can climb out, a path in an option value, a PowerShell provider path such as `env:`) is
not covered by it and asks with `rule: "default"`, never a silent refusal. A `session` or
`workspace` grant still covers such a command. Since contract 1.32. `rules` is the list
of `{ action, resource, effect: "allow" }` rules a `session` or `workspace` answer would
record, so a client can show them before the person picks: for `bash`, one rule per part of
the command built from its leading literal words (`git push *` from `git push origin main`,
`git -C dir status *` past git's global options), none for a part with redirection or
substitution; a destructive part never gets a wildcard: deletes (`rm`, `rmdir`, `rd`, `del`,
`erase`, `Remove-Item`) and `git branch -D` are remembered only as the exact command, and
`git push` with a force flag or `+` refspec, `git reset --hard`, `git clean` and a discarding
`git checkout` (`--` or `.`) remember nothing, so their card offers once or deny; and a
remembered `session` or `workspace` rule covers a destructive part only when it is that exact
command, so `git push *` never covers `git push --force`; for an MCP tool, its full name with
resource `*`; for `write`, `edit` and every other tool, empty, since those are approved once
at a time.

`preview` shows a `write` or `edit` call's consequence before anyone answers:
`{ path, before, after }`, the file as it is and as the call would leave it. The tool computes
it with its own dry logic (the edit's exact replacement over the file's current content,
line endings and `replaceAll` included; the write's whole new content), never by running the
call. `path` is relative to the session's working directory with `/` separators, or absolute
outside it; `before` is `null` when the file does not exist yet. There is no preview when the
call would fail (an edit whose `oldText` does not match once), for a memory note the call would
only propose, for binary content, or when either side is over 256 KiB of UTF-8: a cut diff
would misstate the consequence, so a client falls back to the arguments. `GET /asks` carries
the same `preview` on the pending ask.

`questions` (since contract 1.47) makes the ask a question put to the keeper instead of a request
for leave: one or more `{ id, text, header?, choices, many?, free? }`, `choices` being
`{ label, detail? }` rows. He picks one choice, several when `many`, and may answer in his own words
when `free` or when there are no choices. It is granted by answering: `POST /asks/{callId}` with
`answers`, `{ "<question id>": ["<choice label or his own words>"] }`, one entry for every question.
An answer left out, empty, given twice, longer than 4000 characters or not among the choices is
refused with a sentence and the ask stays open. Declining it is a plain denial. No rule, preset,
posture, quiet session, standing grant, promoted rule class or time-saving decider answers a
question for him, and no answer to one is evidence for the keeper decider. `permission_ask` keeps the
`questions`. The engine asks this way when an MCP server elicits a form that its defaults cannot fill
and that is made of choices and text only; a form that needs a number or a date without a default is
declined to the server as before, and so is any such form where nobody can answer it. Carried through a stop, the turn that
follows tells the creature the questions and the answers in words, and lets no call through.

`rule` is `outside` (since contract 1.47) when an agent program working for the creature asks before a
step of its own. The engine did not raise it and does not weigh it: no preset, default, posture,
promoted rule class or decider answers it. Only what the keeper set himself comes first: a rule of his
that denies, or a bot's `tools`, refuses it with no `gate.ask`, and an allow of his that stands (a
grant, an allow rule, a quiet session) answers it. `reason` is why the program asks, in its own words.
`choices` are the answers it takes, in its order and its words, each
`{ id, label, note?, verdict: "granted" | "denied" }`. The keeper's pick goes back as `choice` on
`POST /asks/{callId}`, with that choice's `verdict`; what a choice promises beyond this once, such as
not asking again in this session, the program keeps and the engine does not. With no `choice` the
verdict alone is the program's plain allow or decline. `rules` is empty. One request of the program is
one ask, also when it covers several files: `arguments.changes` then lists them all and `preview` shows
them together. Carried through a stop it has no `choices`, since the program that offered them is gone.

Codex gets the decision or the empty answer first. A note explaining a refusal or an unanswered
question can follow as a steer only while the turn that asked is still running. A helper's note
never steers the main thread, and a late note never steers the next turn.

### gate.permission

Fires when the trust gate decides on a tool call.

| Field | Type | Meaning |
|---|---|---|
| `decision` | `PermissionDecision` | `{ tool, callId, verdict, gate, scope?, asked?, reason?, note?, answers?, choice? }`. |

`verdict` is `granted` or `denied`. `gate` says who decided: `policy` (a preset rule),
`default` (the preset's fallback), `user` (an interactive answer) or `headless` (no one to
ask; the answer is no and `keywork run` flags it).

`gate` can also be `trusted`: the fixed read-only posture a trusted workspace gets decided it.

`gate` is `quiet` when a quiet session's posture granted the call instead of a person
(`POST /sessions/{id}/quiet { on: true }`, since contract 1.5), always with `scope: "session"`
and `asked: false`, and no `gate.ask` before it. Quiet grants a call only when a `session`
answer to its ask would record rules (`gate.ask`'s `rules`), none of them blanket (a bare
`<program> *`), no part of the command destructive in the sense above (deletes, `git branch -D`,
force pushes, `git reset --hard`, `git clean`, a discarding `git checkout`), the rules together
covering every part of the command, and the ask not coming from the trusted posture's
write-capable forms (`rule: "trusted"`). Those rules join the session's grants as a `session`
answer's would. `write`, `edit` and anything else still fire `gate.ask`. It is a new origin on
purpose: a client that tallies a person's answers, and `keywork sessions decisions`, never count
a quiet grant as one. Turning quiet off revokes nothing it granted, and `keywork run` and every
other headless gate never go quiet.

`gate` is `outside` (since contract 1.47) when an agent program running for a creature did something
it did not ask about, as its settings or its `mode` have it: always `granted` with `asked: false`, no
`scope` and no `gate.ask` before it. It fires when the step is over, just before its `tool.finished`,
since only then is it known that the program did not ask. The keeper approved nothing: it is never his
verdict in the keeper decider's ledger, and `keywork sessions decisions` says `by: "program"`.

The decision carries an optional `scope` when a person's grant decided it: `once`,
`session` or `workspace` on the answer to an ask (`POST /asks/{callId}`), and `session` or
`workspace` with `gate: "user"` on a later call an earlier grant covered without asking, whether
an answer recorded it or it was granted ahead of an ask (`POST /permissions/workspace/grant` and
`POST /permissions/session/{sessionId}/grant`, which also take every tool of one MCP server as
the one rule `{ action: "mcp", resource: "<server>__*" }`). A denial carries no `scope`.

`asked` says whether this verdict answered an ask: `true` when a guard was asked (a person,
or the headless guard saying no), `false` when a rule, the trusted posture, the preset's
fallback or a standing grant decided without asking. It is what tells a person's fresh
`session` answer apart from the later calls that answer covers, which otherwise carry the same
`gate: "user"` and `scope`. keywork sets it on every decision since contract 1.3; a decision
journaled before then has none.

`reason` says why a person denied: `unsafe` (the call should not run), `not-now` (the moment,
not the call: stop, not that, later) or `other`. The TUI asks for it with one more key after
`n` (`[u] unsafe  [n] not now  [o] other`; escape and enter answer `other`), and a client sends
it as `reason` on `POST /asks/{callId}`. A grant never carries one, nor does a denial by a rule
or the headless guard; a pane closing or an agent swap answers its pending asks `not-now`. A
denial without `reason` was answered by a client that does not send one. Since contract 1.4.
The distinction exists for evidence: a decider scored against the person's answers must not
count a `not-now` as a judgment of the call.

`note` is the person's own words on a denial, the free text an `other` answer asks for (sent as
`note` on `POST /asks/{callId}`, trimmed, at most 1000 characters). Since contract 1.6. The
model reads both: the refused call's `tool.finished` output opens with `declined by user` and
the reason (`· they judged this call unsafe`, `· not now`), quotes the note on its own line
(`The user said: "…"`), and closes with one sentence telling the model the person declined the
call, so it did not run and changed nothing, that it must not ask for it again in this turn, in
that form or another, unless the person asks, and that it never reports it as done (since
contract 1.41; before, a `not-now` read "though the call itself may be fine later", which a model
took as leave to ask again at once). A headless refusal opens with `not approved: this run has no
one to ask` and closes with a line saying the call did not run, not to retry it or a variant
unless the person asks, and never to report it as done. An ask that timed out under `keywork serve` is still a `headless`
decision, but the model reads `not approved: nobody answered the ask in time, so the person
probably stepped away and the call was refused` instead, since someone could have answered
(since contract 1.7). Asks a closing or recomposing server refuses keep the headless line.

`answers` is what the keeper answered when the ask carried `questions`, by question id. Only on a
grant. Since contract 1.47.

`choice` is the `id` of the answer he picked when the ask carried `choices`, on a grant or a denial.
Absent when the client sent a verdict alone. An ask that covered several steps settles with one
`gate.permission` for each of them, all with the same `verdict` and `choice`. Since contract 1.47.

A question that waited through a stop (`carried: true` in `GET /asks`) settles on its session's stream
exactly as a live one does: when the keeper answers it, `gate.permission` fires for that `callId`
with `gate: "user"`, `asked: true`, and `scope: "once"` on a grant (or the denial's `reason` and
`note`, or the `answers` to its questions), before the turn that carries the work on starts, and the session's journal keeps it, so a
session read again shows the call answered. Since contract 1.41.

### gate.preset

Fires when the active permission preset changes.

| Field | Type | Meaning |
|---|---|---|
| `from` | `string` | The preset being left. |
| `to` | `string` | The preset now active. |

### session.mode

Fires when the session's mode changes.

| Field | Type | Meaning |
|---|---|---|
| `mode` | `string` | The mode name. |

### context.injected

Fires when something other than the conversation is added to the model's context.

| Field | Type | Meaning |
|---|---|---|
| `injection` | `ContextInjection` | `{ source, id?, scope? }`. |

`source` is one of `memory-bootstrap`, `memory-recall`, `memory-action`, `skill`,
`project-instructions`, `repo-map`, `subagent`, `creature`. `id` names the thing injected (a
skill name, a note id, a creature's slug) and `scope` the memory scope, where those apply.

### diagnostics.published

Fires after a file save when the language port publishes diagnostics for it.

| Field | Type | Meaning |
|---|---|---|
| `path` | `string` | The saved file. |
| `count` | `number` | How many diagnostics it now carries. |

### shell.reset

Fires when the session's shell state was reset. The payload has no fields beyond the
optional `replay`.

### extension.notice

Fires when the extension host has something to say about one extension: a quarantine (level
`error`, the message names the extension, the phase and the thrown reason), or a line the
extension wrote through its own logger. A consumer that toasts shows `error` and `warn`;
`info` belongs in a log. Not journaled; a resumed session does not replay notices.

| Field | Type | Meaning |
|---|---|---|
| `extension` | `string` | The extension's name (its file stem). |
| `level` | `"info" \| "warn" \| "error"` | How loud the notice is. |
| `message` | `string` | One readable line. |
| `detail` | `unknown` | Optional structured context the extension attached. |

Two producers that are not extension files use this envelope. The `review` extension emits one
notice per hunk verdict (see `keywork.review.verdict` below). The `keeper` extension emits one
notice when a promoted rule class decided an ask for the keeper (contract 1.23): `message` reads
`decided for you: <tool> (<rule class>) ...`, and `detail` is `{ recordId, ruleClass, callId, tool,
creature? }`, where `recordId` is the ledger row `POST /creatures/{slug}/overturn` takes to label
the call wrong and demote the class. The ask itself never reaches `GET /asks`: the queue settles it
with a non-user gate, so `gate.permission` follows with `asked: true` and no keeper answered.

### engine.error

Fires when a listener throws, when a turn fails, or when post-turn settling fails. A listener
that throws while handling `engine.error` is dropped silently, so the bus cannot loop.

| Field | Type | Meaning |
|---|---|---|
| `error` | `Error` | The failure. |

## Memory decisions

Memory's small judgment calls go through one port, the memory decider
(`packages/engine/src/memory/decider.ts`; the design is
[`backlog/121-jev-memory.md`](backlog/121-jev-memory.md)): which recalled notes to add before
an edit or a command, whether a daily-log entry goes to the distiller, how two similar notes
relate, whether a note still holds after a diff, whether an unlinked mention should become a
link card. Every decision is a record, the builtin's as much as any other, so a session can say
why a note arrived. `memory.decider` in the user config picks the decider. `builtin`, the
default, is keywork's own rules and, where a judgment needs one, the chat model, exactly as
before the port existed. `jev` asks TypeSafe's Jev, on the person's own key, the questions an
eval has proven for the pinned model (none yet; `KEYWORK_DECIDER_TRIAL=1` in the environment
lets Jev take every question on that one machine), and the builtin answers everything else, and
every question Jev could not or would not settle, with the reason named in `fallback`.

### memory.decided

Fires once per decision taken inside a turn. Today that is point-of-action recall: one event
per mutating tool call (`write`, `edit`, `bash`) whose memory search found at least one
candidate note, emitted before the `context.injected` events for the notes it kept. Journaled
as a `memory_decision` custom entry and re-emitted with `replay: true` when the session is
opened, so a recorded session holds why memory injected what it did beside the injection
itself. Decisions taken outside a turn (Gardener sweeps at session close and arc close, bot
sweeps, `keywork memory drift`) go through the same decider and produce the same record, but
ride no session bus yet; 121-5 gives them a machine-local log and a process-level server event.

| Field | Type | Meaning |
|---|---|---|
| `decision` | `MemoryDecision` | The decision, below. |

`MemoryDecision`:

| Field | Type | Meaning |
|---|---|---|
| `id` | `string` | Unique per decision. |
| `question` | `string` | The catalog id with its version: `action-relevance@1`, `entry-durability@1`, `pair-relation@1`, `drift-verdict@1`, `mention-is-link@1`; `entry-kind@1`, `search-relevance@1` and `skill-applies@1` are reserved. Rewording a question bumps its version. |
| `about` | object | What was decided: `{ kind: "call", callId }`, `{ kind: "pair", older, newer }`, `{ kind: "entry", entryId }`, `{ kind: "note", note }`, `{ kind: "mention", note, target }` or `{ kind: "query", query }`. Which note of a pair is older is computed from the notes' `created` stamps. |
| `candidates` | `string[]` | The note names or entry ids offered, in the order offered; never bodies. |
| `choice` | `{ kept, dropped }` or `string` | The outcome that took effect. For `action-relevance@1`, the candidate names kept (in injection order) and dropped. Otherwise one option: `entry-durability@1` answers `new-durable`, `changes-a-note`, `reinforces-a-note`, `episodic` or `unsure`; `pair-relation@1` answers `duplicate`, `newer-supersedes-older`, `older-still-holds`, `contradiction`, `distinct` or `unsure`; `drift-verdict@1` answers `hold`, `stale` or `unsure`; `mention-is-link@1` answers `link` or `no-link`. |
| `scores` | `Record<string, number>`, optional | Probability per candidate (a recall or mention question) or per option (a choice); absent for a rule with no score. On an `undecided` fallback these are the odds Jev gave before the builtin took over. |
| `confidence` | `number`, optional | The decider's confidence in its choice. For the builtin it is the chat model's self-reported confidence on a pair, the number the Gardener's thresholds read. For Jev it is TypeSafe's `confidence` on a choice, and on a recall the smallest `\|2p - 1\|` among the kept notes Jev scored. |
| `decider` | `"builtin" \| "jev"` | Who decided what took effect. A recall is `jev` when Jev settled at least one candidate. |
| `model` | `string`, optional | The decision model version that answered, present whenever an answer came back (on an `unproven-model` fallback, the version that answered instead of the pinned one). |
| `rule` | `string`, optional | The builtin's rule in words, for a builtin decision and for the candidates the rule settled inside a Jev recall: `[[Auth Tokens]] shares "auth" with the path; [[Old Auth]] is superseded`, `jaccard 0.41 · judged by closing:anthropic`, `asked drift:anthropic · the diff renames mintToken`. |
| `fallback` | `{ reason, undecided? }`, optional | Why the builtin decided when `jev` was selected: `no-key`, `refused` (TypeSafe answered 401 or 403; no further call until the key changes), `late`, `rate-limited` (429), `overloaded` (529), `malformed` (a 400, 413, 415 or 422, or an answer that does not fit the questions asked), `unreachable` (no connection, or a server error other than 529), `degraded` (three failures in a row opened a 60-second breaker), `undecided` or `unproven-model`; `undecided` names the candidates left to the rule. Never present while `memory.decider` is `builtin`, and absent under `jev` for a question no eval has proven yet, because the builtin answering it is the design rather than a failure. |
| `latencyMs` | `number` | How long the decision took, in whole milliseconds. |
| `waitedMs` | `number`, optional | Hot path only: what the decision added after the tool finished. |
| `inputTokens` | `number`, optional | The decision model's reported input tokens, for cost. |
| `stateHash` | `string`, optional | SHA-256 of the state sent, so a replay can prove it rebuilt the same question. |

The builtin's action rule speaks once per candidate, in candidate order. A kept note `shares`
up to three words with the path or the command, or `is near the path in meaning` when only the
semantic leg found it. A dropped note `is superseded`, `was already surfaced` this session,
`is only a graph neighbor`, `is past the 3-note cap` or `would pass the 1024-token budget`
(the numbers are the session's own caps).

Jev's recall asks about at most five candidates that policy has not already screened out
(superseded, already surfaced). A note at odds of 0.10 or less is dropped; at 0.90 or more it
is kept and injected first; anything between is the builtin rule's call and is named in
`fallback.undecided`. The note cap and the token budget still apply to whatever Jev ranked
first. The questions, their wording and their bands live in
`packages/engine/src/memory/jev-questions.ts`.

## Model policy

A creature's model policy names a candidate per task class (`strong`, `loop`, `decide`,
`vision`), each `inherit` or `{ provider, model }`, resolved creature first, then workspace,
then user (`packages/engine/src/models/policy/`). The nearest candidate leads a turn and the
outer levels are its fallbacks; `fallbackProvider` switches between them on a live stream.

### model.fallback

Fires when a turn's provider switched from one candidate of the creature's policy to the next:
the first failed before it streamed anything (a context-length refusal, a 429, a 503, a server
down, a moderation refusal). A switch never happens after text or a tool call reached the
transcript, because a second model's reply would be spliced onto the first's. Rides the session
whose turn switched. Never replayed. Since contract 1.8.

| Field | Type | Meaning |
|---|---|---|
| `class` | `"strong" \| "loop" \| "decide" \| "vision"` | The task class the policy was resolved for. |
| `from` | `string` | The candidate that failed, as `provider/model`. |
| `to` | `string` | The candidate now streaming, as `provider/model`. |
| `trigger` | `"context-length" \| "rate-limited" \| "saturated" \| "down" \| "moderation"` | What the failure was classified as. |
| `cloud` | `boolean` | True when the switch left a local server for a cloud provider, which only happens for a creature whose `creature.json` sets `cloudFallback: true`. |

## Server events

`keywork serve` adds a few event kinds of its own beside the engine vocabulary
(`serverEventTypes` in `packages/server/src/events.ts`; the envelope's `type` enum in `/doc` is
the union of both lists). They describe process-level state rather than one session's turn, so
their `sessionId` is the empty string, and `/events?session=<id>` passes them through to every
session filter. They are never replayed from a journal; a client that reconnects re-fetches the
state they announce.

### memory.inbox

Fires when the review inbox is recounted: after every memory write over HTTP (approve, discard,
revert, every airlock verb) and whenever the served memory port reports a change (the same
places the terminal's inbox feed recounts). The counts are the whole inbox, not a delta, so a
client replaces its number rather than adding. The "needs you" threshold stays in the client
(`defaultInboxThreshold` 3, rising edge).

| Field | Type | Meaning |
|---|---|---|
| `count` | `number` | Every staged item waiting, the number `GET /memory/inbox` answers. |
| `staged` | `number` | Untrusted writes held in `.staging/` (`note`, `daily`, `moc`). |
| `airlock` | `number` | Arc close reviews (`arc-distillation`, `arc-question`). |
| `proposals` | `number` | Every other gardener proposal (merge, supersession, link, promotion, preference, skill, drift, forget). |
| `contradictions` | `number` | `contradiction` reviews. |

An untrusted workspace never fires it: memory is inert there and the count is always zero.

### surface.changed

Fires when one of the process-level surfaces a status pane shows has changed, so a client
re-fetches that family whole rather than merging a delta. One event with a `kind` serves all
five surfaces because each is cheap to re-read and consumed by exactly one pane (118-3).

| Field | Type | Meaning |
|---|---|---|
| `kind` | `"mcp" \| "arcs" \| "bots" \| "workspaces" \| "permissions"` | Which family changed: re-fetch `GET /mcp`, `GET /arcs`, `GET /bots`, `GET /workspaces` (and `GET /workspace`, whose trust and declaration ride under `workspaces`) or `GET /permissions`. |

Where it fires: `mcp` wherever the MCP registry notifies its subscribers (a server connecting,
dropping, changing its catalog, and after `restart` and `enabled`); `arcs` wherever the arc
service notifies (create, close, abandon, a session binding or release, airlock triage, and a
theme worn or taken off through `POST /arcs/{slug}/theme`, whose `theme` then rides on the arc in
`GET /arcs` so every client dresses the arc alike); `bots` after a bot is created or a session is bound to one; `workspaces` after the workspace is trusted
and declared, a named workspace is created or chosen, and a focus dir is linked or unlinked;
`permissions` after a grant ahead of an ask (`POST /permissions/workspace/grant`,
`POST /permissions/session/{sessionId}/grant`), after either revoke, after an ask is
answered `granted` with a `session` or `workspace` scope, when a session's quiet posture is
turned on or off, when a quiet grant adds a rule the session did not hold, and after
`POST /workspace/trust` recomposed the server with the workspace trusted (its answer says
`recomposed: true`; since contract 1.6). A verb that
changed nothing fires nothing. The payload carries no detail on purpose: the family's
`GET` is the source of truth.

### session.removed

Fires after `DELETE /sessions/{id}` moves a session to the trash (`<sessionDir>/.trash/`). The
session no longer appears in `GET /sessions`; a client drops its row and closes any view of it.
Memory notes it wrote stay, forks keep pointing at it, and `POST /trash/{id}/restore` undoes the
move. A session with a running turn is never removed (the route answers 409).

| Field | Type | Meaning |
|---|---|---|
| `sessionId` | `string` | The removed session. |

### session.restored

Fires after `POST /trash/{id}/restore` moves a session back from the trash. It appears in
`GET /sessions` again with everything it had.

| Field | Type | Meaning |
|---|---|---|
| `sessionId` | `string` | The restored session. |

### session.state

The one server event that belongs to a session: its `sessionId` is the session's id, not the
empty string. Fires after every session verb (`prompt`, `model`, `thinking`, `effort`, `mode`,
`compact`, `undo`, `redo`, `restore`, `rename`, `quiet`, `flush`, `forget`) and again once a turn's messages are persisted, carrying
the whole current state rather than what changed, so a client replaces its copy. It replaces
nothing in the engine vocabulary: `turn.started` still opens a turn and `queue.changed` still
announces the queue.

| Field | Type | Meaning |
|---|---|---|
| `model` | `string`, optional | The model in force as `provider/model`; absent when the provider declares no model id and the session recorded no choice. |
| `thinking` | `boolean` | Whether extended thinking is requested for the next prompt. |
| `effort` | `EffortLevel`, optional | The reasoning effort in force; absent means the provider default. |
| `mode` | `string`, optional | The mode the keeper chose for the agent program this session works through, by its `id` in `agents[].modes`; absent when he chose none, and the program follows his own settings for it. Since contract 1.47. |
| `title` | `string` | The session's title, pinned or not. |
| `leafId` | `string \| null` | The session entry the next message will follow; `null` for an empty session. |
| `arc` | `string`, optional | The arc the session is bound to; absent when unbound. |
| `bot` | `string`, optional | The bot the session runs as; absent when it runs as no bot. |
| `quiet` | `boolean` | Whether the session is quiet: its gate grants on its own what a `session` answer would cover (`POST /sessions/{id}/quiet`; see `gate.permission`). Since contract 1.5. |
| `undoable` | `boolean` | Whether `POST /sessions/{id}/undo` has a prompt or a file checkpoint to take back. |
| `redoable` | `boolean` | Whether `POST /sessions/{id}/redo` has a staged undo or restore, or a file checkpoint, to take back. |

It also fires after `POST /sessions/{id}/arc` and `POST /sessions/{id}/bot` change a live
session's binding, and when an arc close releases the session.

### session.settled

Fires when the after-turn settler did something to a session: a memory flush ran, the session
was compacted, or settling produced a notice. The same settler the terminal pane runs (memory
flush when the context passes the flush line, compaction when it passes the compaction line,
once per turn, and between tool batches when a running turn passes the compaction line) runs
under `keywork serve`, so a client sees the same flushes and compactions the pane would. A quiet
settle fires nothing. Carries the session's id.

| Field | Type | Meaning |
|---|---|---|
| `phase` | `"after-turn" \| "between-tool-batches" \| "requested"` | When it ran: after the turn, between two tool batches of a running turn, or on `POST /sessions/{id}/compact` or `POST /sessions/{id}/flush`. |
| `flushed` | `number` | How many messages the memory flush exchanged with the model (0 when no flush ran). The flush itself lands in the session log as a `memory_flush` entry; see [Memory flush entries](#memory-flush-entries). |
| `compacted` | `CompactionEntry \| null` | The compaction entry written, or `null` when nothing was compacted. |
| `notices` | `string[]` | What the pane would have shown: the compaction line, or why a flush or compaction failed. |

The compaction line's `context now N of W` is the same reading `GET /sessions/{id}/context`
answers right after it: everything the next request carries, measured fresh from the shorter
history (`basis: "estimated"` until the provider reports again). Since contract 1.6; before,
it counted the conversation alone.

### session.tree

Fires after a verb changes the shape of a session's entry tree, so a client re-fetches
`GET /sessions/{id}/entries` rather than patching its copy. Carries the session's id, like
`session.state`. `POST /sessions/{id}/leaf` also records a `session.state` envelope (the host
writes it as part of the move, so it arrives first) because the leaf is part of the state.
`POST /sessions/{id}/restore` moves the leaf too, so it records `leaf` the same way, naming the
`restore` entry it wrote, which is the new leaf. `POST /sessions/{id}/forget` does the same with
the `context_edit` entry it wrote.

| Field | Type | Meaning |
|---|---|---|
| `reason` | `"fork" \| "label" \| "leaf"` | Which verb changed the tree: `POST /sessions/{id}/fork`, `/label`, or `/leaf`, `/restore` and `/forget`. |
| `entryId` | `string \| null` | The entry the verb named (on a restore, the entry it recorded); `null` only for a leaf move to the empty root. |
| `forkedTo` | `string`, optional | On `fork`, the new session's id. The event rides the session that was forked, not the new one. |

### changes.updated

Fires when the files a session's diff shows may have changed: once per burst of finished
`write`, `edit` or `bash` tool calls (the same pairing of `tool.started` and `tool.finished` the
terminal diff pane follows, `followMutations` in the engine; calls that land within the same
16 ms quiet window, or while a listing is in flight, fold into one trailing event), and after `POST /sessions/{id}/undo`,
`/redo` or `/restore` put files back. Carries the id of the session whose turn or verb did it. `paths` is the
whole list `GET /sessions/{id}/changes` would answer at that moment, not a delta, so a client
replaces its list; the per-file sides still come from `GET /sessions/{id}/changes/file`. Never
fires on a server started with `--no-checkpoints`, where there is no baseline to diff against.

| Field | Type | Meaning |
|---|---|---|
| `paths` | `string[]` | Every path this session's turns touched that differs from the session-start baseline, relative to the workspace root. Since contract 1.6 the list is the session's own; before, it was every changed file in the workspace. |
| `turn` | `number`, optional | The highest 1-based turn ordinal of this session attributed to those paths, which is the turn that just touched them; absent when nothing differs or nothing is attributed. |

`GET /sessions` sums the last listing announced for each session as its row's `changes`
(`{ files, added, deleted }`), so a desk can show a session's changes before it opens any
stream. A session with no announcement in this server process shows the totals its latest
`turn_facts` froze (`session`), so a restart keeps the figure; a session that never settled a
turn has no `changes` on its row.

### creature.changed

Fires when a creature's own facts changed in a way no session event carries, so a client
re-fetches `GET /creatures` or `GET /creatures/{slug}` whole rather than merging a delta. Thread
state (working, waiting, back) keeps riding the session events; this event only says that the set
of creatures, or the set of a creature's sessions, is different now. Fires wherever the creatures
port notifies its subscribers. Since contract 1.8.

| Field | Type | Meaning |
|---|---|---|
| `slug` | `string` | The creature. |
| `change` | `"created" \| "updated" \| "paused" \| "resumed" \| "removed" \| "conversation" \| "threads"` | Why: `created` after `POST /creatures`; `updated` after `PATCH /creatures/{slug}` (a rename, a body or a policy change, since contract 1.14), and when the creature takes on another temperament of its range (`arrange`'s `temperament`, or `PUT /creatures/{slug}/manner` from a bound project) or settles back to its favourite after half an hour without a turn, so `manner` reads differently (since contract 1.41); `paused` and `resumed` after `POST /creatures/{slug}/pause` and `/resume` (since contract 1.14); `removed` after a confirmed `DELETE /creatures/{slug}`; `conversation` when the first `GET /creatures/{slug}` opened the conversation (a read with one idempotent side effect, kept for milestone one); `threads` when a thread was opened or finished (its summary entry reached the conversation). |

### creature.handoff

Fires when the tally of how often one creature handed work to another changed, so a console that
draws which creatures work together updates one pair without re-fetching
`GET /creature-handoffs`, which serves the whole tally for a cold start. A hand-off is a creature
message (the `message` tool, or `POST /mesh/messages`) from one creature in the workspace to
another on this machine that was delivered into the receiver's conversation. Nothing else
counts: not a message refused (its shape, the receiver's inbound policy, a missing receiver or
conversation, a repeat, the hourly limits), not one to or from a creature on another machine,
not a creature's message to itself, not an agent's `ask` over MCP, and not a thread reporting
back to its own creature. The two directions of a pair are separate rows. The server counts each hand-off as it is delivered and
keeps the tally for the workspace under the node's state, saved on every change, so it outlives
a restart; it is never rebuilt from history and began empty with contract 1.36. Removing a
creature (a confirmed `DELETE /creatures/{slug}`) drops every pair that names it, with one
`dropped` event each, so a creature made again under the same slug starts from none. The tally
is a count for display: it grants, widens and implies nothing about what any creature may do.
Since contract 1.36; an older server sends none and serves no `GET /creature-handoffs`.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"counted" \| "dropped"` | `counted` when a hand-off was delivered; `dropped` when the pair left the tally with a removed creature. |
| `handoff.from` | `string` | The slug of the creature that handed the work over. |
| `handoff.to` | `string` | The slug of the creature it was handed to. |
| `handoff.count` | `number` | Hand-offs from `from` to `to` so far, at least 1; on `dropped`, the count the pair had when it went. |
| `handoff.lastAt` | `string` | When the latest of them was delivered (ISO 8601). |

### creature.ledger

Fires when an entry in a creature's ledger opened, changed or left the kept list, so the keeper's
console updates one row of its per-creature panel without re-fetching
`GET /creatures/{slug}/ledger`, which serves the whole ledger for a cold start. The ledger is the
creature's questions for the keeper and its tasks, kept as history after their sessions are
cleared. Not the keeper ledger behind `GET /creatures/{slug}/report`, nor the memory ledger.

A question is `waiting`, then `answered`. It is a permission ask on one of the creature's sessions
(its conversation, a chore run, a thread, or a sub-agent of one), waiting from when it joins
`GET /asks` until it leaves it, or a chore held on a write or act grant set the keeper has not
accepted, waiting while `GET /routines/needs-you` lists its `grants` item. A task is `running`,
then `finished` until the keeper looks (`POST /creatures/{slug}/ledger/{id}/seen`), then `done`;
or `blocked` when it failed, timed out, ran over budget or could not deliver. A task is a chore run,
from its thread's opening to its `routine.finished`, or a thread of kind `thread`, until its first
report reaches the conversation. The conversation's own turns are not tasks, and a sub-agent's work
belongs to the session that delegated it.

The server writes every change as it happens and keeps the ledger for the workspace under the
node's state (`creatures/ledger.json` beside the hand-off tally), so it outlives a restart and
the sessions it names. It is never rebuilt from history and began empty with contract 1.37; the
one thing read back is which chores are held on grants, from the chore journal at every start. When the next server starts, a question
about an ask a stopped server left waiting is answered `lapsed` unless the ask is carried through
the stop (`carried: true` in `GET /asks`), and a task it left running is `blocked` unless a question
of its thread is carried, when the task stays `running` and the answer carries its work on (both
since contract 1.41); those settle without an event. Each creature keeps its 50 most recent closed entries; an older one
leaves the list with `change: "folded"` and adds to `folded`. Open entries are always kept.
Removing a creature (a confirmed `DELETE /creatures/{slug}`) drops its ledger with no event of
its own beside `creature.changed`, so a creature made again under the same slug starts from none.
The ledger is a record for display: it grants, widens and implies nothing about what any creature
may do, and a question is answered only where it was asked. Since contract 1.37; an older server
sends none and serves no `GET /creatures/{slug}/ledger`.

Work in a bound project is on the creature's ledger too (since contract 1.40). A project's threads
run in that project's own runtime, which keeps their questions and their tasks for the home's
creature by the same rules (a permission ask on the thread or a sub-agent of it is a question; the
thread is a task, titled with the opening words of what was asked until the thread has a title of
its own). Since contract 1.41 the task stands for what the keeper asked for: it runs across the
thread's turns until a turn delivers work (`finished`) or fails (`blocked`), so a reply that only
asks for leave keeps it running, and when a question is asked in the thread, or a turn delivers,
while no task runs there, a task opens first, titled with the words that turn was asked (for a turn
carrying on one the engine stopped in, the words that turn was asked); before, it ran until the
thread's first turn settled. This server reads them from that runtime with
`GET /creatures/{slug}/ledger?visitor=<its workspace identity>` at the moments it reads that
project's worksites: at start, as soon as that runtime says something changed there
(`POST /creature-projects/{project}/changed`, sent when a turn of one of its threads begins or one of
its questions or tasks changes, whether the turn was started from here or from the project's own
console), and then once a second while a thread there has a turn running. It carries each as its own
entry with `project` set to the project's id: opened, changed and folded as any entry, and marked
seen here. Such a question is answered on the project's server, with
`POST /asks/{callId}` there, where it waits in that server's `GET /asks`; its entry here follows
within about a second. A restart of this server does not settle a project's entries, since their
work did not stop with it; a project's runtime that stops answers its own open questions `lapsed` and
its running tasks `blocked` when it starts again, and this server learns that the next time it reads
that project. A project's entry takes no short conversation, which runs only on the server where the
work runs.

An entry may carry a short conversation about it (since contract 1.38; a 1.37 server sends no
`conversation`, which a client reads as `null`). `POST /creatures/{slug}/ledger/{id}/conversation`
opens one, a fresh session of kind `thread` on this server, titled `About: <entry title>`, its
journal naming the entry (`keywork.creature.ledger-conversation`, so `GET /sessions/{id}` carries
`ledgerEntry: { creature, id }`), and framed with the entry so the creature speaks first. It talks
on the creature's conversation model, as its main conversation does, and never needs the model its
work threads use (since contract 1.39; a 1.38 server chose the work-thread model, so with a model
that serves only conversations the request failed without an answer). Asking
again for the same entry answers the same conversation, open or ended; a question already answered
with no conversation is refused. The conversation ends when the entry's question is answered
(granted, denied or lapsed, `endedBy: "answer"`) or when the keeper closes it with
`POST /creatures/{slug}/ledger/{id}/conversation/close` (`endedBy: "keeper"`, which also stops a
running turn). Ended is read-only and kept in two places: the conversation's own journal gains a
`keywork.creature.conversation-ended` entry `{ at, by, decided }`, so `POST /sessions/{id}/prompt`
and `/inject` answer 409, `GET /sessions/{id}` still reads it with `endedAt`, and it is no longer
among the creature's live `threads`; and the entry's `conversation.state` becomes `ended`, so the
console still reaches it from the entry. One line saying what was decided goes into the creature's
main conversation as a creature report (`The conversation about "<title>" ended: the keeper allowed
it.`). Both survive a restart, and a question the stop answers `lapsed` ends its conversation at
the next start. Each change fires this event with `change: "changed"`. The conversation answers no
question and grants nothing: a permission question is still answered with `POST /asks/{callId}`, and
the conversation's own tool calls pass the same gate as any thread's. It is for work on this server
only: an entry whose `project` is set is refused with 409, since its work runs in that project's
runtime.

| Field | Type | Meaning |
|---|---|---|
| `creature` | `string` | The creature's slug. |
| `change` | `"opened" \| "changed" \| "folded"` | `opened` for a new entry; `changed` when its state, title or session changed; `folded` when it left the kept list. |
| `entry.id` | `string` | Stable for the life of the entry. |
| `entry.kind` | `"question" \| "task"` | What it is. |
| `entry.state` | `"waiting" \| "answered" \| "running" \| "finished" \| "done" \| "blocked"` | The first two for a question, the rest for a task. |
| `entry.title` | `string` | Plain words: `Allow bash git push origin main?`, `May the chore "Morning triage" write?`, or the chore's or thread's title. |
| `entry.directory` | `string` | The working directory of the session the work lives in; the workspace for a chore held on grants. |
| `entry.session` | `string \| null` | That session while it is in the session directory; `null` while it is in the trash (it comes back with `POST /trash/{id}/restore`) or when there never was one. |
| `entry.openedAt` | `string` | When it opened (ISO 8601). |
| `entry.closedAt` | `string \| null` | When it was answered, finished or blocked; `null` while it is open. Marking a task seen leaves it as it was. |
| `entry.answer` | `"granted" \| "denied" \| "lapsed" \| null` | On an answered question: what the answer was, or `lapsed` when nobody answered (the ask timed out, its session or the server closed first, or the chore stopped needing the acceptance some other way). `null` otherwise. |
| `entry.about` | `object` | `{ kind: "ask", callId, tool }` (answer it with `POST /asks/{callId}`), `{ kind: "grants", routineId }` (accept it on the chore), `{ kind: "chore", routineId, runId }` or `{ kind: "thread" }`. |
| `entry.conversation` | `object \| null` | `{ session, state, openedAt, endedAt, endedBy }` once a conversation about the entry was opened: `session` is its session, `state` is `open` or `ended`, `endedAt` and `endedBy` (`answer` or `keeper`) are `null` while it is open. `null` when none was opened. Since contract 1.38. |
| `entry.project` | `string \| null` | The bound project's id (as in `GET /creatures/{slug}/projects`) when the work runs in that project's runtime: `session` and `directory` are then that runtime's, and a question is answered there. `null` for work on this server. Since contract 1.40. |
| `folded` | `number` | How many of the creature's closed entries have left the list so far. |

### creature.deliveries

Fires when something is shelved in the storehouse, opened by the keeper, or folded out of the kept list,
so a console that draws the storehouse follows it without re-fetching `GET /creature-deliveries`, which
serves the whole storehouse for a cold start. The storehouse holds work: a delivery is one piece of
finished work a creature delivered, and a plain reply stays in the conversation. A finished turn of the
creature's own conversation, of one of its threads or of its thread in a bound project delivers when it
changed files (where the server keeps no checkpoints, or the creature's workshop works on a copy of the
workspace, when it ran a tool that writes); a thread of its own it sent away to do work also delivers when
it first finishes (never a ledger entry's short conversation); a chore run delivers when its run row says
`delivered`; a plain reply never delivers, at home or in a project, and a failed or interrupted turn
delivers nothing (since contract 1.41, for project threads too). A turn carrying on one the engine
stopped in lists every file both changed. A turn's own `turn.completed`
names the delivery it made, or `null`, and this event comes before it. Work in a bound project counts: that project's runtime keeps its deliveries for the creature
and this server reads them as it reads that project's ledger, so a project's delivery arrives here within
about a second of its turn ending. Each creature keeps its 50 latest; older ones fold into a count that
only grows while the creature stands. Deliveries, and whether each was opened, are kept for the
workspace under the node's state and outlive a restart; removing a creature drops its own. For display
only: a delivery grants, widens and implies nothing. Server event (`sessionId` is `""`). Since contract
1.41.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"delivered" \| "opened" \| "folded"` | `delivered` for a new delivery; `opened` when the keeper opened it (`POST /creature-deliveries/{id}/opened`); `folded` when it left the kept list. |
| `delivery.id` | `string` | Stable for the life of the delivery. |
| `delivery.creature` | `string` | The creature's slug. |
| `delivery.line` | `string` | The one report line: the first sentence of what the creature said, or `Changed <files>.` when it said nothing. |
| `delivery.title` | `string \| null` | The thread's or chore's title, or the opening words of what was asked; `null` for the creature's own conversation. |
| `delivery.files` | `{ path, added, deleted }[]` | Each file the delivering turn changed, relative to `directory`, with lines added and deleted; empty for a thread or chore that changed none, or where the server cannot see the changes (it keeps no checkpoints, or the workshop works on a copy). |
| `delivery.at` | `string` | When it was delivered (ISO 8601). |
| `delivery.directory` | `string` | The folder the work was done in. |
| `delivery.session` | `string \| null` | The conversation it came from, opened on the server named by `project`; `null` while that conversation is in the trash. |
| `delivery.project` | `string \| null` | The bound project's id when the work ran in that project's runtime; `null` for work on this server. |
| `delivery.about` | `object` | `{ kind: "conversation" }`, `{ kind: "thread" }` or `{ kind: "chore", routineId, runId }`. |
| `delivery.openedAt` | `string \| null` | When the keeper opened it; `null` until then, kept across a restart. |
| `folded` | `number` | How many of that creature's deliveries have folded out of the list so far. |

### feed.item

Fires when an item of the feed was added, changed, put away, folded out of the kept list or dropped,
so a console that draws the feed follows it without re-fetching `GET /feed`, which serves the kept
items for a cold start (and, with `?after=<seq>`, what changed since a cursor). The feed is where
everything the creatures of this workspace do or need reaches the keeper: one item for each piece of
work (a turn of a creature's own conversation, a thread, a chore run, a thread in a bound project),
added once and changed in place, and one for each thing that has no session (a repair question, a
chore held on its grant set or with an invalid file, the memory inbox at three waiting, an honour).
It is built from the events and records the engine already has: turns (`turn.started`,
`turn.completed` with its `delivery`, `turn.interrupted`, `engine.error`), `creature.ledger` (every
question of work on this server), `creature.deliveries`, `routine.fired`, `routine.finished`,
`routine.needs`, `creature.promises`, `memory.inbox`, `creature.honours`, and `show.*` for the
windows that belong to each item. A conversation turn started by a thread's report makes no item
unless it asks, delivers or stops; a turn carrying on one the engine stopped in continues that
item; a sub-agent's work belongs to the item of the session that delegated it. A thread in a bound
project is that project's runtime's own item: the runtime makes it from its own turns, questions,
deliveries and windows, exactly as here, and this server carries it as it reads that runtime
(`GET /feed?visitor=<this workspace>`, after a cursor, on the visits it already makes for the
ledger and the storehouse), so it reads working, needs-you, delivered, replied or stopped as each
turn there goes, with its times from there; its `session` and every `ref` of its set are that
runtime's, and pressing it here passes the press to that runtime. When the server starts, an item of
this server left working by a stopped server reads `stopped`, unless a question of it was carried
through the stop; a bound project's runtime settles its own the same way when it starts, and this
server carries that at its next visit. The
server keeps the feed for the workspace under the node's state (`creatures/feed.json`), saved on
every change, so it outlives a restart; it began empty with contract 1.44 and is never rebuilt from
history. It rings nothing: ringing stays with `notifications.notice`. For display only: an item
grants, widens and implies nothing, and a question is answered where it was asked. Server event
(`sessionId` is `""`). Since contract 1.44.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"added" \| "changed" \| "put-away" \| "folded" \| "dropped"` | `put-away` when the keeper (`POST /feed/{id}/put-away`) or the engine (a question answered, a need gone, or by age, with `item.aged` true) put it away; `folded` when a put-away item left the kept list (each creature keeps its newest 200 put away and counts the rest in `GET /feed`'s `folded`); `dropped` when it left with a removed creature. |
| `item.id` | `string` | Stable for the life of the item. |
| `item.seq` | `number` | The feed's cursor: rises with every change of any item, so `GET /feed?after=<seq>` answers what changed since. |
| `item.creature` | `string \| null` | The creature's slug; `null` for the memory inbox and the stead's own honours. |
| `item.about` | `object` | `{ kind: "conversation", turn }` (`turn` the prompt's entry id), `{ kind: "thread" }`, `{ kind: "chore", routineId, runId }` (`runId` null for a chore held with no run), `{ kind: "upkeep", questionId, promise }`, `{ kind: "memory" }` or `{ kind: "honour", honour: { holder, kind, tier, with } }`. |
| `item.title` | `string` | Plain words for the work: the thread's or chore's title, the opening words of what was asked, the question's sentence, the honour. |
| `item.state` | `"working" \| "needs-you" \| "delivered" \| "replied" \| "stopped" \| "earned"` | `needs-you` while a question of the work waits; `working` while a turn runs; then how its last turn ended: a delivery, words only, or an interruption or error. An item put away is history, whatever its state. A thread in a bound project takes its state from that project's runtime's own item for it. |
| `item.line` | `{ text, by, at, since } \| null` | One line of at most 140 characters. While the turn runs, the creature can give its own line (`by: "creature"`, from `show`'s `say`). When the turn ends, the engine gives the delivery's line, the reply's first sentence or the error (`by: "engine"`). While an ask waits on the active feed, the engine shows the summary for the call in `item.needs`, even across a restart. Each answer reveals the next waiting call. The latest line for the work is still there when no ask remains or the item goes into history. A thread in a bound project takes its line from that project's runtime. A line that replaces another within two minutes keeps the earlier `since`, so a console plays a line's arrival only when `at` equals `since`. |
| `item.needs` | `object \| null` | With `needs-you` only, the oldest thing waiting: `{ kind: "ask", callId, tool }` (answered with `POST /asks/{callId}`, on the project's server when `project` is set), `{ kind: "grants", routineId }`, `{ kind: "run", routineId, runId }`, `{ kind: "invalid", routineId }`, `{ kind: "question", questionId, choices }` (`POST /creatures/{slug}/questions/{id}`) or `{ kind: "review", pending }`. |
| `item.tier` | `"interrupt" \| "digest" \| "log"` | By the rules `notifications.notice` uses, extended: `needs-you` takes its notice's tier, a chore run's end its run row's `notify.tier`, and otherwise `delivered` and `stopped` are `digest` and `working`, `replied` and `earned` are `log`. A quieted item reads `log`. |
| `item.held` | `boolean` | True when its state last changed while quiet hours or do not disturb held, for a tier other than `log`; every held item turns false when quiet ends. Never true for a quieted item. |
| `item.stale` | `boolean` | A working item with no sign of life for ten minutes (no streamed delta, tool call, line or window); it clears at the next. A thread in a bound project is stale when that runtime's item is, or when that runtime has not answered this server's visits for ten minutes. A mark, not a state. |
| `item.session` | `string \| null` | The session the work lives in, on the project's server when `project` is set. |
| `item.project` | `string \| null` | The bound project's id when the work runs in that project's runtime. |
| `item.directory` | `string \| null` | The folder the work was done in. |
| `item.delivery` | `string \| null` | The storehouse delivery it made. |
| `item.files` | `{ path, added, deleted }[]` | That delivery's files, relative to `directory`. |
| `item.set` | `object \| null` | The windows that belong to it: `{ by, out, things }`. `by` is `creature` when the creature showed something in that work and `engine` for the default the engine plans when it showed nothing; `out` is true while any thing stands out; each thing is `{ setting, standing, kind, ref, title }`, `standing` `out`, `ready` (kept, not out: `show.ready`) or `planned` (the engine's default, `setting` null until he presses). A delivery plans a diff per file of that delivery, at most three, the most lines changed first, with `ref` the route that serves it (`/sessions/<session>/changes/file?path=<path>&delivery=<id>`), and its conversation; needs-you, a stop and a reply plan the conversation; a chore held with no run plans the chore; the memory inbox plans the memory pane. `POST /feed/{id}/set-out` and `/take-in` move it. For a thread in a bound project every `setting` and `ref` is that project's runtime's: the diff and the conversation are served there, and the settings fire `show.*` there. |
| `item.at`, `item.stateAt`, `item.changedAt` | `string` | When it was added, when its state last changed (a console moves and rings an item only when this moves), and when anything about it last changed. |
| `item.settledAt` | `string \| null` | When it reached `delivered`, `replied`, `stopped` or `earned`; null while working or needing the keeper. |
| `item.seenAt`, `item.openedAt`, `item.quietedAt`, `item.putAwayAt` | `string \| null` | When it was last seen since its state changed (`POST /feed/{id}/seen`), when the keeper last pressed it (`set-out`), when he quieted it (`POST /feed/{id}/quiet`; a quieted item changes silently until it needs him), and when it was put away (a later change of state brings it back). |
| `item.aged` | `boolean` | True when the engine put it away by age, so a console lets it leave quietly: a settled item (`delivered`, `replied`, `stopped`, `earned`) twenty minutes after it was seen, and, beyond 100 settled items on the feed, the oldest, seen or not. An item never seen is not aged; one that needs the keeper never is; one whose set stands out waits until it is taken in. A thread in a bound project is aged here by its own `seenAt`, and also when that project's runtime ages its own item for it. The engine checks once a minute, and the bound of 100 also as each item settles. False otherwise, and again when the item comes back. |

### creature.worksites

Fires when a row of the worksite tally appeared or changed, so a console that draws each folder a
creature has worked in follows one row without re-fetching `GET /creature-worksites`, which serves
the whole tally for a cold start. A worksite is a folder a creature worked in, one row per creature
and folder. With `root` the directory a conversation started in: when `root` is a repository (it
holds `.git`), every conversation there that had a turn counts toward `root`, from its first turn,
and no folder inside it is ever a worksite. Otherwise the conversation counts toward each immediate
child folder of `root` in which it changed a file, and toward `root` itself only for a file changed
directly in it. A file changed outside `root` counts toward the nearest folder above the file that
holds `.git`, as a row whose `root` is that folder (a few checks up the path, remembered per
folder), and toward nothing when no folder above it holds one. A changed file is a `write` or
`edit` tool call with a `path` that succeeded, as the session journal records it; nothing else
counts, so talking, reading and searching count toward nothing, and neither does a command, since
each command is a fresh process started in `root` and the text of a command is never read for a
folder. `.keywork`, the stead's own state, is never a worksite. A sub-agent's work belongs to the
conversation that delegated it.

A bound project's threads run in that project's own runtime, and that runtime counts them by the
same rule, for the creature that sent the work, with `root` the project's directory: a project that
is a parent folder of several repositories gives a row for each child folder a thread changed files
in, and a project that is itself a repository gives one row. The creature's own server reads those
rows from the project's runtime with `GET /creature-worksites?visitor=<its workspace identity>`, over
the same ticket and the same check it makes before starting a thread there, and carries them as its
own rows with `project` set to the project's id; this grants nothing new, since it learns only about
work done for its own creatures. It reads them when it starts, and after it starts a thread there
once a second for as long as one of that project's visiting threads has a turn running, so a project
row's `active` and its new rows follow the thread within about a second. A project whose runtime
does not answer keeps the rows last read, with `active` false. When one folder was worked in both
from a bound project and from a conversation started here, it is one row carrying the project, and
its `conversations` adds the two. On Windows two spellings of one folder are one row.

Conversations from before contract 1.39 are counted once, from the session journals (sub-agents'
included, and in a project's runtime the project threads it ran for other workspaces' creatures),
when a 1.39 server first starts for the workspace. After that the server counts work as it happens and keeps the tally
for the workspace under the node's state (`creatures/worksites.json` beside the hand-off tally),
saved whenever a row is announced, so a restart reads that file and never the journals. Rows only
grow: later work never takes a building away, and a session moved to the trash keeps its count.
Removing a creature (a confirmed `DELETE /creatures/{slug}`) drops its rows, with one `dropped` event
each, so a creature made again under the same slug starts from none. The event never fires for each
tool call: it fires when a row appears, when its `conversations` changes, or when its `active` flips,
and `latest` rides along with those; rows a project's runtime keeps for visiting creatures fire
nothing there. The tally is for display: it grants, widens and implies nothing about what any
creature may do. Since contract 1.39; an older server sends none and serves no
`GET /creature-worksites`.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"changed" \| "dropped"` | `changed` when the row appeared or changed, carrying it as it now stands; `dropped` when it left the tally with a removed creature, carrying it as it was. |
| `worksite.creature` | `string` | The creature's slug. |
| `worksite.directory` | `string` | The worksite, an absolute path in the form a session reports its `cwd`. |
| `worksite.root` | `string` | The directory the conversations started in: this workspace, or the bound project's directory; for a file changed outside it, the repository folder itself. Equal to `directory` when the root is itself the worksite. |
| `worksite.project` | `string \| null` | The bound project's id (as in `GET /creatures/{slug}/projects`) when the work ran in a bound project; `null` otherwise. |
| `worksite.conversations` | `number` | How many of the creature's conversations worked there, at least 1. |
| `worksite.since` | `string` | The first work there (ISO 8601). |
| `worksite.latest` | `string` | The latest work there (ISO 8601). For a repository root, a turn's start or end; otherwise a changed file. |
| `worksite.active` | `boolean` | Whether a turn is running now in a conversation that has worked there. |

### creature.honours

Fires when a creature or the stead earned an honour while the server runs, or when a removed
creature's honours left with it, so a console plays its ring of light on what was just earned
without re-fetching `GET /creature-honours`, which serves every honour held for a cold start. An
honour is a fact with its proof: once earned it is never taken away, never re-earned and never
counts down, and the event and the route carry only what was earned, never a count in progress,
so no surface can show how close anything is.

A creature earns `conversations` at 10, 100 and 1,000 of its conversations that had a turn;
`night` when a turn of its work finished between midnight and five in the morning, this machine's
time; `partners` at 10 and 100 hand-offs with one partner, both directions of the hand-off tally
together (`with` the partner, one row per partner and tier); `tower` at 30 and 300 conversations in
one folder of the worksite tally (`with` the folder); `standing` at each full year since it was
made; `range` at 4, 8 and 12 kinds of tool, each used successfully ten times, where a kind is a
tool's name as it was called; and `run` at 7, 30 and 100 days in a row, this machine's calendar,
each with a finished turn of its work. When a run ends nothing is said and nothing changes. The
stead earns `first-creature`, `hamlet` (three creatures at once), `town` (eight at once),
`paved-road` (the first pair to reach 20 hand-offs both ways together, `with` the two slugs joined
by `+` in alphabetical order) and `first-tower` (the first `tower` of any creature, `with` the
folder). A sub-agent's work belongs to the creature that delegated it. A creature's threads in a
bound project count exactly as its work here: that project's runtime keeps the dated facts of the
threads it ran for this workspace's creatures, and this server reads them with
`GET /creature-honours?visitor=<its workspace identity>` at the moments it reads that project's
worksites, so a turn finished in a project thread counts toward `conversations`, `night`, `range`
and `run` within about a second.

Honours from before contract 1.40 are counted once, from the session journals, the hand-off tally,
the worksite tally and the creatures' own files, when a 1.40 server first starts for the workspace,
and fire no event; so does anything learnt later that was earned before this server started, such as
a project's facts read after a start. After that the server weighs honours as work happens and keeps
them, with the facts they are weighed from, for the workspace under the node's state
(`creatures/honours.json` beside the hand-off tally), so a restart reads that file and never the
journals. Removing a creature (a confirmed `DELETE /creatures/{slug}`) drops its honours, with one
`dropped` event each; the stead's own stay. Honours are for display: they grant, widen and imply
nothing about what any creature may do. Since contract 1.40; an older server sends none and serves
no `GET /creature-honours`.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"earned" \| "dropped"` | `earned` when the honour was earned while this server runs; `dropped` when it left with a removed creature. |
| `honour.holder` | `string \| null` | The creature's slug, or `null` for the stead's own. |
| `honour.kind` | `"conversations" \| "night" \| "partners" \| "tower" \| "standing" \| "range" \| "run" \| "first-creature" \| "hamlet" \| "town" \| "paved-road" \| "first-tower"` | What was earned. |
| `honour.tier` | `number` | 1 for the first step of a kind, 2 for the next, and so on; a creature that reached 100 conversations holds tiers 1 and 2 as two rows. |
| `honour.with` | `string \| null` | The partner for `partners`, the folder for `tower` and `first-tower`, the pair for `paved-road`; `null` otherwise. A row is named by `holder`, `kind`, `tier` and `with`. |
| `honour.earnedAt` | `string` | When it was earned (ISO 8601). For hand-offs and folders counted before contract 1.40 the engine kept no finer fact, so it is the latest time the honour is known to have been held by, and `proof` says "counted by". |
| `honour.proof` | `string` | One plain sentence a keeper can check, such as `Ten conversations; the tenth began on 20 November 2026.` |

### creature.scenes

Fires when a creature kept a scene or one was forgotten, so a console's list of a creature's scenes
follows without re-fetching `GET /creatures/{slug}/scenes`, which serves them for a cold start. A
scene is an arrangement a creature keeps by name with its window tools and sets out again: what it
had out, and where each thing stood. The creature keeps one with `arrange` and `keep` (what it has
out, or the `panes` it names, as they stand now), sets it out again with `arrange` and `scene`, and
lets it go with `arrange` and `forget`; the keeper sets one out with
`POST /creatures/{slug}/scenes/{name}/set-out` and forgets one with
`DELETE /creatures/{slug}/scenes/{name}`. A scene may belong to a place in the stead (the place
`from` names when it is kept, or the one project all its things rose from), and pressing that place
sets it out. Setting a scene out passes the same gate and limits as setting each thing out by hand:
a terminal or a screen in it asks the keeper every time, each thing spends one of the creature's
settings an hour, and no more than twelve stand outside at once. A creature keeps at most 12; the
thirteenth is refused in words that name the limit, and keeping a name it already keeps replaces
that scene. The server keeps scenes for the workspace under the node's state
(`creatures/scenes.json`). Removing a creature drops its scenes, with one `forgotten` event each.
A creature working in a thread of a bound project keeps its scenes here too: that project's runtime
reads the creature's scenes from this server's keeping and sends a scene kept there with
`PUT /creatures/{slug}/scenes/{name}`, so it is listed, counted against the same twelve and
announced here like any other, and it belongs to that project's place unless `from` named
another. Its things are the project's, so it is set out in the project: from a thread there, or at
the keeper's press here, which this server passes to that project's runtime (`stopped` says so when
that runtime does not answer); setting it out from a thread elsewhere is refused in words. Since
contract 1.40; an older server sends none.

| Field | Type | Meaning |
|---|---|---|
| `creature` | `string` | The creature's slug. |
| `change` | `"kept" \| "forgotten"` | `kept` when the creature kept a scene, new or replacing one of the same name; `forgotten` when it was forgotten or left with a removed creature. |
| `scene.creature` | `string` | The creature's slug. |
| `scene.name` | `string` | As the creature named it, trimmed, at most 40 characters; one per creature and name, compared without regard to case. |
| `scene.place` | `object \| null` | The place in the stead it belongs to, in the shape a setting's `place` has, or `null`. |
| `scene.holds` | `object[]` | `{ kind, title }` for each thing it sets out, in order: `kind` a setting's `what.kind`, `title` its title or, without one, its ref. |
| `scene.keptAt` | `string` | When it was kept (ISO 8601). |

### creature.promises

Fires whenever what a creature keeps changes: a chore ran, failed, was tried again or stopped, a check
found something new, a model server was found answering or silent, a repair began, tried again or ended,
or a question was asked or answered. A later check that finds the same thing fires none (`checkedAt`
alone moving is not news). The payload is the whole body `GET /creatures/{slug}/promises` serves, so a consumer replaces
what it held for the creature; an empty `promises` list means the creature is gone. Each creature keeps
four promises, always in this order: `chores-ran`, `models-reachable`, `workshop-healthy` and
`gates-valid`, each with what it checks in words and the evidence found. A broken promise starts a
bounded repair where the engine can repair it: a failed chore is run again with backoff, at most five
times in a row, and a model server that stops answering while the creature talks with you is asked again
three times over about three and a half minutes. A repair that works is recorded and tells nobody. One
that fails ends in one question, with the choices that would fix it; `notifications.notice` rings for it
once. Nothing here counts down: `nextAt` is when a repair tries again, for display. Server event. Since
contract 1.41.

| Field | Type | Meaning |
|---|---|---|
| `creature` | `string` | The creature's slug. |
| `promises[].kind` | `"chores-ran" \| "models-reachable" \| "workshop-healthy" \| "gates-valid"` | Which promise. |
| `promises[].state` | `"kept" \| "repairing" \| "broken" \| "unknown"` | `unknown` while there is nothing to judge (no chore yet, a model not asked yet). |
| `promises[].checks` | `string` | Exactly what the engine checks for it today, in plain words. |
| `promises[].evidence` | `object[]` | `{ subject, checkedAt, found, ok }` per thing checked: a chore, a model with what the creature uses it for, the workshop, a gate. `ok` is `null` when there is nothing to judge. |
| `promises[].repairs` | `object[]` | `{ subject, startedAt, tries, bound, nextAt, endedAt, outcome }`, `outcome` `repairing`, `repaired` or `failed`. |
| `questions` | `object[]` | Each `{ id, creature, promise, sentence, address, lastFailure, since, choices, about }`: one question per cause. `sentence` asks it in a keeper's words, names the creature and carries no model, address or engine word: `Una's model is not answering. Is its server running?`, `"Morning look" did not run: Una's model is not answering.`, `Una's chore "Morning look" kept failing, so it stopped. Try it again?`. The detail is in fields of its own, to show small on asking: the silent model is `about.model`, `address` the address its server was asked at (`null` when the cause is not a silent model), and `lastFailure` what failed the last time, in the engine's words (`null` for a silent model). `choices` are `{ id: "retry", label }`, `{ id: "model", label, models }` (the `{ provider, model }` references that would answer for the work waiting: from each model server connected on the stead, the models it reports when asked as the question is composed, whether or not its connection lists any, and none from a server that does not answer; from a market provider, the models it lists) and `{ id: "off", label }` (when only chores wait). `about` is `{ chores, conversation, model, workshop, host, sends }`: the chores and whether talking with the keeper wait on it, and the silent model when that is the cause; `workshop` the workshop a workshop question is about (since contract 1.42); `host` and `sends` the host a sealed workshop was refused and whether it was a send (since contract 1.42, both `null` on every other question). A refused host asks `promise: "gates-valid"`, `id` `reach-<workshop>-read-<host>` or `reach-<workshop>-send-<host>`, `address` the host, `sentence` such as `Quoll tried to reach raw.githubusercontent.com, which its workshop does not reach. Let it read from raw.githubusercontent.com from now on?` or `Quoll tried to send something to registry.npmjs.org, where it may only read. Sending there can publish or change things, with any key in its folders. Let it send there too?`, with `{ id: "allow", label: "Let it read from there" }` (or `"Let it send there too"`) and `{ id: "refuse", label: "Keep it refused" }`. Answer with `POST /creatures/{slug}/questions/{id}`. |

### creature.talking

Fires when what a creature's conversation talks on changes: the model, whether it can use tools, or
whether any model can answer it at all. The causes are the keeper's choice for talking (`models.strong`
through `PATCH /creatures/{slug}` or a question's "Choose another model"), a new starting model while
the choice is `inherit`, a model set on the conversation itself, a connection added, removed or given a
key, and a model server answering, when asked, that it does not call tools. The payload is the creature's
`talking` as `GET /creatures/{slug}` serves it, so a consumer replaces what it held. It fires only for a
creature whose profile was read since the server started (the read gives the first value), and never when
a later look finds the same thing. For display only: it grants nothing. Server event (`sessionId` is
`""`). Since contract 1.41.

| Field | Type | Meaning |
|---|---|---|
| `slug` | `string` | The creature. |
| `talking` | `object` | `{ provider, model, mode, detail?, projectCheck? }`: the model the conversation talks on from its next turn; `mode` is `tools`, or `chat` for a model that can talk but cannot use tools, with `detail` the same plain sentence `GET /models` gives the starting model's `conversation` (`mill/puppet answered without calling a tool when it was asked to, so it can talk but cannot use tools.`) and, for a loopback model with enough context, `projectCheck` `{ endpoint, model }` for an explicit tool check. Or `{ refused, detail }` when no model can answer it (`refused` the IR-18 code, `detail` in words). |

### model.wait

Fires when a turn has waited two seconds on a model that is not answering yet, and again when that
wait is over, so the stead can show what is holding work up; `GET /model-waits` serves the waits
standing now for a cold start. Unlike the other server events it carries the waiting session's id
in the envelope. Only waits the engine already observes are reported, and no queue is kept for
this: a turn whose model request failed and that is waiting to try again. A wait is `limited` when
the provider said it is rate limited (429) and `busy` when it said it is overloaded or timed out
(408, or 500 and above). A provider that cannot be reached is not a busy model and is not reported.
The wait lasts across the tries of one turn until the model answers or the turn ends. A wait
shorter than two seconds is never reported, and `over` fires only for a wait that was. No retry
time, attempt or count is carried, so nothing can count down. For display only. Since contract
1.40; an older server sends none and serves no `GET /model-waits`.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"waiting" \| "over"` | `waiting` once the wait has lasted two seconds; `over` when the model answered, the turn ended, or the session settled. |
| `wait.session` | `string` | The waiting session, the same as the envelope's `sessionId`. |
| `wait.creature` | `string \| null` | The creature whose work waits (a sub-agent's wait is its creature's), or `null`. |
| `wait.server` | `string \| null` | The origin of the local model server it waits on, as `GET /models` gives a server's `root` (for example `http://127.0.0.1:11434`); `null` for a cloud provider. |
| `wait.reason` | `"busy" \| "limited"` | Why the model is not answering yet. |
| `wait.since` | `string` | When the wait began (ISO 8601). |

### notifications.notice

Fires once for each thing that would notify the keeper, as it happens, carrying the tier the engine
decided for it, so a client never decides one; `GET /notifications` serves what is held now and the
keeper's settings for a cold start. The tiers: `interrupt` for a question waiting on the keeper (a gate
ask), a question a failed repair asks (`question`, one per cause, from `GET /creatures/{slug}/promises`),
a chore that needs the keeper (its last run needs them, its file is invalid, or a run is parked on its
grant set) and the memory inbox rising to three items waiting for review; `digest` for a chore whose grant
set waits with no run held on it and for a finished run of a chore that notifies `always`; `log` for a
finished run that needs nobody otherwise. A chore run that ends needing the keeper is announced once, as
the chore's `run` need. A scheduled run that failed and will be tried again tells nobody; a chore that
kept failing and stopped is announced once, as its creature's `question`, never also as a chore need. A
question that waited through a stop of the engine is not announced again when it starts: one that
already rang stays told, and one quiet held stays held. A notice is `held` while quiet hours or do not
disturb hold it back, whatever its tier but `log`; outside quiet a digest-tier notice arrives at once,
with no bell, in the unseen digest (`notifications.digest` follows it). A client rings for
`tier: "interrupt"` with `held: false` and for nothing else. While quiet holds, creatures keep working
and a question still waits in `GET /asks`. For display and ringing only: a notice grants, widens and
implies nothing. Server event (`sessionId` is `""`). Since contract 1.41; an older server sends none
and serves no `GET /notifications`.

| Field | Type | Meaning |
|---|---|---|
| `notice.id` | `string` | Stable for the thing: `ask:<callId>`, `question:<creature>/<questionId>`, `chore:<creature>/<routineId>/<need>` (with `/<runId>` when a run is named), `run:<runId>`, or `inbox`. |
| `notice.tier` | `"interrupt" \| "digest" \| "log"` | How the keeper hears of it. |
| `notice.held` | `boolean` | True while quiet holds it back (an `interrupt` or a `digest`); it then arrives in the digest when quiet ends. Never true for a `log`. |
| `notice.creature` | `string \| null` | The creature it concerns, or `null`. |
| `notice.session` | `string \| null` | The session it concerns, or `null`. |
| `notice.title` | `string` | One line a keeper who knows nothing of the engine understands, standing alone in a toast or on the card of what waited: who (the creature's name), what they want, about what. `Osk asks to write notes/first.md`, `Osk asks to run bun test`, `Osk's chore "Tidy notes" asks to write files`, `Osk's chore "Tidy notes" stopped because it ran past its 10-minute budget`, `Osk finished the chore "Tidy notes"`, `3 things in memory wait for your review`, the question's own `sentence`, which names the creature. It carries no identifier and no engine word; what an app needs to act is in `about`. Since contract 1.41. |
| `notice.at` | `string` | When it happened (ISO 8601). |
| `notice.about` | `object` | `{ kind: "ask", callId, tool }`, `{ kind: "question", questionId, promise }`, `{ kind: "chore", routineId, need, runId }` (`need` one of `grants`, `run`, `disabled`, `invalid`), `{ kind: "run", routineId, runId }` or `{ kind: "inbox", pending }`. |

### notifications.quiet

Fires when quiet begins, changes its reason, or ends: quiet hours reaching their start or end, or the
keeper switching do not disturb on or off. While quiet holds nothing interrupts, a creature's panes do
not rise by themselves (its `show` sets things out beside the conversation as cards and its `arrange`
moves nothing), and its work goes on. Every workspace server of a machine reckons quiet from the same
settings and clock. Server event. Since contract 1.41.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"began" \| "changed" \| "ended"` | `changed` when the reason changed while quiet went on. |
| `quiet` | `object \| null` | `{ reason, since, until }`, or `null` once quiet ended. `reason` is `do-not-disturb` (it wins while both hold) or `quiet-hours`; `since` when it began; `until` the end of quiet hours, `null` while do not disturb holds. |

### notifications.digest

Fires when a digest is ready and when the keeper puts it away. Outside quiet, a thing that can wait (a
digest-tier notice) arrives at once: it joins the unseen digest, or makes one when none stands, and rings
nothing. When quiet ends, everything held arrives as one digest. No empty digest is sent. A new digest
carries the notices of an unseen one before it (one line per notice id, the newest kept) and replaces it,
so at most one stands unseen. There are no set times for digests. Server event. Since contract 1.41.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"ready" \| "seen"` | `seen` after `POST /notifications/digests/{id}/seen`. |
| `digest.id` | `string` | The digest's id. |
| `digest.at` | `string` | When it was composed (ISO 8601). |
| `digest.reason` | `"quiet-ended" \| "arrived"` | What composed it: quiet ending, or a thing that can wait arriving outside quiet. |
| `digest.notices` | `Notice[]` | What waited, interrupts first and then the rest, each oldest first, at most 50, each with `held: false`. |
| `digest.folded` | `number` | How many more waited beyond the 50 listed. |
| `digest.seenAt` | `string \| null` | When the keeper put it away. |

### notifications.settings

Fires when the keeper's notification settings change, through any workspace server of the machine
(`PATCH /notifications`). Server event. Since contract 1.41.

| Field | Type | Meaning |
|---|---|---|
| `settings.quietHours` | `{ on, start, end }` | A daily span of `HH:MM` times in `tz` that may cross midnight; off by default, with 22:00 to 07:00 ready. |
| `settings.doNotDisturb` | `boolean` | A switch that holds until it is switched off. |
| `settings.tz` | `string \| null` | An IANA zone, or `null` for the machine's own. |

### routine.fired

A chore (code name `routine`) is scheduled or triggered work a creature does on its own: a file at
`routines/<id>.json` beside the creature's `bot.md`, indexed in the node's SQLite journal. Its
runs are sessions bound to the creature's bot and tagged `kind: "routine"`. Two events describe
a run from the outside; the run's own turn, tool and gate events ride the run's session as usual.
The envelope's `sessionId` is the run's session id once the run has one, and the empty string for
a run that ended before a session opened (refused by the lock or a cap, or unable to start). They
are never replayed from a journal: a client that reconnects re-reads
`GET /creatures/{slug}/routines/{id}/runs`. Since contract 1.8.

`routine.fired` fires when a run's session has started: after the hourly caps, the per-routine
lock and the consent check let it through. A slot that was skipped or dropped fires no
`routine.fired`; its run row says why. A write or act chore whose grant set the keeper has not
accepted does not end: its run parks (`status: "parked"`, `sessionId: null`) and `routine.needs`
carries the chore's `grants` item; `routine.fired` follows when the keeper accepts and the parked
run proceeds, and `routine.finished` with `process: "cancelled"` when the chore is removed, turned
off (a run started by hand outlives that) or the run is cancelled.

| Field | Type | Meaning |
|---|---|---|
| `runId` | `string` | The run's id, stable for one `(creature, routineId, firedAt, attempt)`. |
| `creature` | `string` | The creature's slug. |
| `routineId` | `string` | The chore's id (its file name without `.json`). |
| `attempt` | `number` | 1 for a slot's first run; above 1 for a retry after a failure or an interruption. |
| `trigger` | `"cron" \| "interval" \| "at" \| "file-watch" \| "webhook" \| "event" \| "manual"` | What fired it. The four after `interval` since contract 1.17. |
| `catchUp` | `boolean` | True when the run catches up a slot missed while the node was down or asleep. |
| `firedAt` | `string` | The slot the run is for (ISO 8601): the cron or interval instant, or when it was run by hand. Runs are idempotent by this and `attempt`. |
| `scheduledFor` | `string` | When the scheduler planned to start it: the slot plus the routine's deterministic stagger, a paced catch-up time, or a backoff retry time. |
| `startedAt` | `string` | When the session started. The run's prompt carries scheduled and actual time so it can apply late-run guardrails. |
| `sessionId` | `string` | The run's session. |

Since contract 1.17 a chore may also fire on an occurrence, and a creature may schedule its own
wakeup; no new event name carries either, and both ride the same three events and the same journal.

- `at` fires once at an instant: the shape of a wakeup a creature asked for with the `schedule`
  tool (REQ-057). Such a chore carries `wake: { requestedAt }`, sits on the chore board like any
  other and is cancelled by the keeper with `DELETE`. A paced wakeup is an `interval` with an
  `until` seven days out at most (RUN-048), above a floor of fifteen minutes. A wakeup runs
  read-only unless it asks for write or act tools that one of the creature's keeper-accepted grant
  sets already covers; anything more parks on its own grant set like every chore. A creature asks
  for at most six wakeups an hour and holds at most twelve waiting.
- `file-watch` fires on changes under the workspace that match its paths or globs, debounced so a
  burst becomes one run (RUN-043). Nothing outside the workspace is watched, and a change that
  resolves outside it is dropped.
- `webhook` fires through `POST /hooks/{slug}/{id}`, served on loopback, with the chore's own token
  from `POST /creatures/{slug}/routines/{id}/hook`; its body is capped by the chore's `maxBytes`.
- `event` fires on a bus event by exact name whose payload matches `where` (dotted paths compared
  for equality); a chore never fires on an event about itself.

An occurrence's payload (the changed paths, the webhook body, the matching events) is untrusted
data (RUN-033): it is saved as `<runId>.trigger.json` beside the run journal's outputs, and the
run's prompt names that file and its size, never its text. A fired trigger is a stored
assignment, never consent: every trigger obeys the hourly caps, the per-chore lock and the park on
an unaccepted grant set, and writes the same run rows.

### routine.finished

Fires once per run row that reaches `status: "ended"`: a run that completed, failed, timed out,
was cancelled or was blocked (minutes or dollars over budget), and every run
the node found unfinished when it started again (`process: "failed"`, with `delivery: "unknown"`
when an effect was in flight; such an effect is never replayed). Since contract 1.8.

| Field | Type | Meaning |
|---|---|---|
| `run` | `RunRow` | The whole run row, exactly as `GET /creatures/{slug}/routines/{id}/runs` serves it. Its `usage.planTokens` (since contract 1.47) counts the tokens a plan covered, cache reads and writes included: the chore's dollar budget cannot measure those, so its minutes budget is what held, and a run its minutes ended says so in `reason`. |
| `disabled` | `string \| null` | Set when this run's failure turned the chore off (five failures in a row by default): the reason, also shown on the chore as `schedule.disabled.reason`. |

`RunRow` fields that matter to a client:

| Field | Type | Meaning |
|---|---|---|
| `status` | `"running" \| "parked" \| "ended" \| "skipped" \| "dropped"` | `parked` means the run waits on the keeper with no turn running: an ask on its session, or (with `sessionId: null`) the grant set of a write or act chore not yet accepted; `skipped` and `dropped` rows never ran, and `reason` says why. |
| `process` | `"completed" \| "failed" \| "cancelled" \| "timed-out" \| "blocked" \| null` | How the run's process ended. Not whether the work arrived. |
| `delivery` | `"delivered" \| "unknown" \| "failed" \| "none" \| null` | Whether the output reached its destination, tracked apart from the process. |
| `verified` | `boolean \| null` | Whether the goal was checked; `null` in milestone one (no verifier yet). |
| `reason` | `string \| null` | Why the run ended other than `completed`, or why a slot was skipped or dropped. |
| `output` | `string \| null` | The file the run's final output was saved to, beside the journal. |
| `notify` | `{ tier: "interrupt" \| "digest" \| "log", at: string \| null } \| null` | How the keeper should hear about it, and when, by the keeper's settings in `GET /notifications`: `interrupt` for anything that needs the keeper, except a scheduled run that failed and is tried again on its own, which is `log` (since contract 1.41), `digest` for a chore that notifies `always`, told at once without a bell, `log` for nothing to report. An `interrupt` or a `digest` surfaces when the run ends, or at the end of quiet hours if they hold. `at` is null when it is not known: a log never surfaces, and an interrupt or digest under do not disturb surfaces when it is switched off. `notifications.notice` says whether the keeper is told now. |

### routine.needs

Fires whenever the set of reasons one chore needs the keeper changes: after `routine.fired` and
`routine.finished`, after the keeper accepts its grant set, and after `PUT` or `DELETE` on the
chore. The payload is the whole current set for that chore, so a consumer replaces what it held
for `(creature, routineId)` and an empty `items` clears it. `GET /routines/needs-you` serves the
same items across every creature for a cold start. Keeper-facing items come from this wire,
never from a pane deriving its own (`adr.keeper-facing-items-come-from-the-wire-never-a-pane`).

| Field | Type | Meaning |
|---|---|---|
| `creature` | `string` | The creature's slug. |
| `routineId` | `string` | The chore's id. |
| `items` | `NeedsYouItem[]` | Each `{ creature, routineId, kind, tier, reason, runId, since, action }`. `kind` is `grants` (held on an unaccepted write or act grant set, or on a check not yet approved; `action` is `{ verb: "accept", digest }` and `runId` the refused run, when one was; `reason` says in plain words what the chore asks to do, `asks to write files`, `asks to run commands and write files` or `asks to check for work by running <command>`, and never carries the digest), `run` (the last run ended and needs you), `disabled` (it kept failing and stopped; `action` is `{ verb: "answer" }` since contract 1.41, and the question with its choices is its creature's in `GET /creatures/{slug}/promises`, whose `about.chores` names this chore) or `invalid`. `tier` is the engine's own decision, the same as the item's notice on `notifications.notice` (since contract 1.41): `digest` for a `grants` item with no run waiting on it, which can wait (its notice arrives at once without a bell) and brings no creature to the porch, and `interrupt` for every other item. `since` is when that began, when known. |

A held run has no session, so the item names the chore, never a thread. A scheduled run that failed
is no `run` item while the chore is tried again on its own (since contract 1.41). Since contract 1.10.

### routine.checked

Fires each time a chore's check ran: before a run its trigger fired, the engine ran the chore's
`check.command` in the workspace's shell with no model and no tokens. Exit 0 means there was nothing to
do, so no run, no thread and no notice follow; any other exit wakes the model, and `routine.fired`
follows. A check that did not finish within `check.timeoutSeconds` or could not start fails the run like
any failure (`routine.finished` with `process: "failed"`), and the chore is tried again on its own. The
command runs only once the keeper has accepted the chore's digest, which covers the exact command; a run
by hand skips the check. The same result is the chore's `lastCheck` on its row and is evidence for its
creature's `chores-ran` promise. Server event. Since contract 1.41.

| Field | Type | Meaning |
|---|---|---|
| `creature` | `string` | The creature's slug. |
| `routineId` | `string` | The chore's id. |
| `check.at` | `string` | When the check ended (ISO 8601). |
| `check.command` | `string` | The command that ran, exactly as accepted. |
| `check.verdict` | `"quiet" \| "woke" \| "failed"` | `quiet` for exit 0, `woke` for any other exit, `failed` when it did not finish in time or could not start. |
| `check.exitCode` | `number \| null` | Its exit code, `null` when it had none. |
| `check.ms` | `number` | How long it ran. |
| `check.found` | `string` | One plain line saying what it found. |
| `check.output` | `string` | The last 4000 characters it printed. Untrusted: the woken run reads it from the file its prompt names, never from its prompt. |

### workshop.changed

Fires when a creature's workshop is raised, started, stopped or removed: from the
`/workshops` routes, and from the node itself when it restarts each running workshop after login
or reboot (`Workshops.restartRunning`). The payload carries the whole record, so the workshop
pane and the stead (a workshop raised on the ranch when a creature gets one, its window lamp lit
while it runs) need no follow-up request; `GET /workshops` stays the source of truth after a
reconnect. A request the node refuses fires nothing: the route's answer carries the refusal. A sealed
workshop that still does not answer after its one stop and wake fires `unanswered` (since contract
1.42): nothing tries it again on its own, and one question about it waits in
`GET /creatures/{slug}/promises`. A sealed workshop made again with another folder shared in, its disk
kept, fires `shared` (since contract 1.42). A sealed workshop fires `reach` (since contract 1.42) when it is refused a host it may not reach, or refused sending to a host it may only read from, and a question about it is asked; when the keeper answers such a question; and when he takes an answer back (`DELETE /workshops/{id}/reach/{host}`). `GET /workshops/{id}` `egress` then says what it may reach. Health is not evented; a pane polls
`GET /workshops/{id}/health`. Since contract 1.8.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"created" \| "started" \| "stopped" \| "removed" \| "shared" \| "unanswered" \| "reach"` | What happened. `removed` carries the record as it was, with `state: "stopped"`. `shared`: the workshop was made again from a saved copy of its own disk with one more folder shared in (`GET /workshops/{id}` lists them in `workspace.shares`). `unanswered`: it runs but does not answer even after it was stopped and woken once. `reach`: what it may reach changed, or a question about a refused host was asked. |
| `workshop.id` | `string` | The workshop, `<creature>-<6 hex>`. |
| `workshop.creature` | `string` | The one creature it belongs to; two creatures never share a workshop. |
| `workshop.substrate` | `"sbx" \| "compose" \| "host"` | `sbx` is a sealed microVM; `host` is a bare directory on the node. |
| `workshop.state` | `"stopped" \| "running"` | The state the node last put it in; health is read separately. |
| `workshop.workdir` | `string` | Where its tools start: `/home/agent/workspace` inside `sbx`, a directory under the node's state dir on `host`. |
| `workshop.brokers` | `string[]` | Model-provider credentials the node swaps in on egress; inside, the workshop sees only sentinels. |
| `workshop.limitations` | `string[]` | What the workshop lacks, said plainly (a bare host has no VM boundary, no egress policy and no credential proxy). |
| `workshop.display` | `boolean` | Whether `GET /workshops/{id}/display` can stream frames. |
| `workshop.createdAt` | `string` | ISO 8601 creation time. |

### workshop.raising

Fires while a sealed workshop is being raised (`POST /workshops`, `POST /creatures` with a
`substrate`, `PUT /creatures/{slug}/workshop`), so a console can say what the wait is for. On the
qualified `sbx` 0.54.1 a raise takes about 16 to 20 seconds once the template is on the machine and
about 9 seconds more the first time, while about 540 MB of template downloads (longer on a slower
line). `workshop.changed` with `change: "created"` follows a raise that worked. A bare host workshop
is raised at once and fires only `refused`. Since contract 1.42.

| Field | Type | Meaning |
|---|---|---|
| `creature` | `string` | The creature the workshop is for. |
| `substrate` | `"sbx" \| "compose" \| "host"` | What is being raised. |
| `at` | `string` | ISO 8601 time of this stage. |
| `stage` | `"qualifying" \| "downloading" \| "building" \| "sealing" \| "sharing" \| "refused"` | `qualifying`: an sbx newer than this engine's pin is having its seal checked on this machine first; `downloading`: the template is not on this machine yet, so it downloads first, then the VM is built; `building`: the VM is built from the template already here; `sealing`: the VM exists and its credentials and egress rules are being applied; `sharing`: a sealed creature was given work in a folder its workshop does not share, so the workshop is being made again from a saved copy of its own disk with that folder shared in (about 11 seconds on this machine; it waits first for any of the creature's turns that is running, and the turn that needs the folder waits for it); `refused`: the raise, or the sharing, ended without one. |
| `folder` | `string` | Only with `stage: "sharing"`, and with `refused` when a sharing was refused: the folder of this machine being shared in. |
| `refused`, `error`, `code`, ... | as a refusal | Only with `stage: "refused"`: the same refusal the route answers, `code` and its facts included. |

### models.changed

Fires when what `GET /models` would answer for one node changed, so the mills pane re-fetches
that node rather than merging a delta: after a probe learned something it did not know before
(`POST /models/probe`, the refresh `GET /models` runs, or the inventory's own scan; since contract
1.41 a probe that learned the same again fires nothing), after a node manifest advertised a different
server list, or when a server's health moved (a breaker opening or closing), and, since contract
1.41, when the keeper's connections changed on disk (`keywork connect` saved one while the server
ran) and the server reloaded them. Since contract 1.47 also with `reason: agents`, when what the
agent programs on this machine report (`agents` in `GET /models` without `?node=`) moved: the first
reading came in, one was signed in or out, its models changed, or a whole percent of any one of its plan's
limits did. That is told at most once a minute, and the last change is always told. The payload carries
no detail on purpose; `GET /models?node=`, or `GET /models` for `agents`, is the source of truth. Since contract 1.8.

| Field | Type | Meaning |
|---|---|---|
| `node` | `string` | The node whose model servers changed. |
| `reason` | `"probe" \| "manifest" \| "health" \| "connections" \| "agents"` | What changed it. `agents` since contract 1.47. |

### jobs.changed

Fires when what `GET /jobs` would answer may have changed: a turn began or ended, a request was asked
or answered, a job's name, model, effort or changed lines moved, a conversation was opened or
removed, a creature or its bound projects changed, a bound project's work moved or its server stopped
or began answering, or a branch read in the background was not the one last answered. It is gathered
to at most twice a second, and may fire when nothing the answer holds is different. It carries
nothing on purpose; `GET /jobs` is the source of truth. A change in a bound project fires on the
home once the home has read it. Since contract 1.47.

The payload is `{}`.

### mesh.listener

The node listens on its tailnet addresses only (one listener per address in
`Status.TailscaleIPs` that a local interface carries, IPv4 and IPv6), only while tailscaled
reports `BackendState == "Running"` with a TUN device, and never while Tailscale Funnel is on
for this node. It polls the status every 5 seconds by default and rebinds on change. Every
inbound connection is identified once by WhoIs on its remote address before any route runs;
admissions and denials are audit rows (`GET /mesh/audit`), not events. One event with a `change`
describes the listener itself. Since contract 1.8.

| `change` | Fields | Meaning |
|---|---|---|
| `bound` | `address`, `port` | A listener opened on a tailnet address (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`), on 47800 unless configured. |
| `unbound` | `address`, `reason` | A listener closed: `not-running`, `userspace-networking`, `no-local-tailnet-address`, `funnel-enabled`, `address-gone` or `closed`. |
| `bind-failed` | `address`, `error` | A planned listener could not open (`EADDRINUSE`, say); the other addresses keep listening and the next poll tries again. |
| `idle` | `reason` | The node moved to listening on nothing, once per change of reason: `not-running`, `userspace-networking`, `no-local-tailnet-address` or `funnel-enabled`. |
| `status-failed` | `error` | A poll could not read the tailscaled status or serve config. Existing listeners stay open; every new connection on them is denied while WhoIs fails, so failing to read is never failing open. |
| `serve-warning` | `message` | Once per distinct message when this node runs Tailscale Serve on a client older than 1.104.4, the release that carries the 2026 Serve security fixes. |

### mesh.pairing

An inbound pairing attempt on this node, through the phases of MESH.md section 3 with one
refinement: the hello carries a SHA-256 commitment to the console's nonce and keys, and the
nonce is revealed only after the target answered, so a machine in the middle cannot search for
keys that make both six-digit codes agree. A client that reconnects re-reads `GET /mesh/pairs`,
whose `pending` carries the same attempts. Every change but `confirming` also leaves an audit
row. Since contract 1.8.

| `change` | Fields | Meaning |
|---|---|---|
| `started` | `pairing` | An identified peer opened an attempt (hello accepted). `pairing` is `{ pairingId, peerStableId, peerUserId, role, caps, confirmation, phase, sas, expiresAt }`; `sas` is `null` until the reveal; `confirmation` is `on-device`, `claim-code` or `endorsement`. |
| `confirming` | `pairing` | The console revealed its nonce; both sides now hold the same six-digit `sas`. A machine with a screen shows it and asks the keeper to compare it with the console (`POST /mesh/pairings/{id}/confirm`). |
| `refused` | `peerStableId`, `reason` | A hello was refused at identify: `not-the-owner`, `other-tailnet`, `needs-a-human` or `unclaimed-needs-a-console`. |
| `aborted` | `pairingId`, `reason` | The attempt ended: `out-of-order`, `caller-changed`, `commitment-mismatch`, `sas-mismatch`, `bad-proof`, `bad-claim-code`, `wrong-confirmation`, `expired` or `cancelled`. Any step out of order aborts; the keeper starts over. |

### mesh.pair

A pair this node trusts came or went. The pair key itself never leaves the key store. Since
contract 1.8.

| `change` | Fields | Meaning |
|---|---|---|
| `added` | `pair` | A pair was stored here (on the target, once both confirmations landed): `{ id, peerStableId, peerUserId, peerTags, peerDeviceKey, role, caps, endpoint, createdAt, confirmedBy }`. |
| `removed` | `pairId`, `peerStableId`, `by` | A pair was forgotten, by the `keeper` here or by a signed `revocation` from an owner console. |

### mesh.grant

A grant lets a creature act on a parcel other than its workshop. A grant is `{ id, issuer,
subject: { creature, node }, target, caps, issuedAt, expiresAt, nonce, signature }`; `caps` are
`{ kind: files:read | files:write, paths }`, `{ kind: exec, commands }` or `{ kind: screen:view |
screen:control | clipboard }`. A client re-reads `GET /mesh/grants` on reconnect. Every change
also leaves an audit row. Since contract 1.8.

| `change` | Fields | Meaning |
|---|---|---|
| `issued` | `grant` | This console signed the grant and the target accepted it. |
| `installed` | `grant` | This node verified the grant's chain to a paired owner console and rendered it into rules for the creature. |
| `refused` | `issuer`, `reason` | A pushed grant was refused: `malformed`, `wrong-target`, `unknown-issuer`, `issuer-not-owner-console`, `bad-signature`, `not-yet-valid`, `expired`, `revoked` or `screen-control-too-long`. |
| `revoked` | `grantId`, `by` | The grant is now denied here, revoked by the `keeper` at this node or by a signed `revocation` pushed from a console. |

### mesh.revocation

A signed revocation could not reach its node yet; the console keeps it and retries. A node that
answers with a 4xx refusal ends the retries and the event says why. Carries no decision, so no
audit row. Since contract 1.8.

| `change` | Fields | Meaning |
|---|---|---|
| `undelivered` | `revocation`, `attempts`, `error` | `revocation` is `{ kind: "grant" \| "pair", id, issuer, target, revokedAt, nonce, signature }`; `attempts` counts deliveries tried so far; `error` is what the last attempt met. |

### mesh.walked

A creature walked through a gate: one envelope per remote tool call that names a live grant for
its creature, emitted before the ordinary gate rules on it, so the desk, the habitat and the
audit all see it. What the gate decided and what the tool said are the audit row and the call's
answer, not a second event; a call refused before the gate (no grant, an invalid grant, a subject
mismatch, a cap outside the grant, the hop limit) leaves an audit row only. Since contract 1.8.

| Field | Type | Meaning |
|---|---|---|
| `origin` | `{ kind: "mesh", creature, node }` | Who acts: the creature and the node it lives on (that node's StableID). |
| `grantId` | `string` | The grant it names. |
| `call` | `ToolCallPart` | `{ type: "tool-call", callId, name, arguments }`, as the gate sees it. |
| `rules` | `PermissionRule[]` | The creature-scoped rules rendered from every live grant for this creature and node. |

### mesh.peers

A tailnet peer's lane changed: the path `GET /mesh/peers` reports for it moved between `direct`,
`peer-relay`, `derp` (and its region) and `offline`. The serving workspace reads the tailscaled status every
15 seconds for this, never the census's hello probes, and says nothing on the first reading, for
a peer that joined or left (the census is re-read for those), or when only a direct endpoint's
port moved. A client that shows lanes updates the named rows or re-reads `GET /mesh/peers`.
Carries no decision, so no audit row. Since contract 1.12.

| Field | Type | Meaning |
|---|---|---|
| `change` | `"lanes"` | The only change today. |
| `peers` | `{ stableId, path }[]` | Each peer whose lane moved, with its new `path`: `{ kind: "direct", endpoint }`, `{ kind: "peer-relay", relay }`, `{ kind: "derp", region }`, `{ kind: "offline" }` or `{ kind: "unknown" }`, the census's own shape. |

### show.proposed

Something was set out for the keeper to see: a file, a diff, a report, a thread, a chore, a link
or a note. The model working a session sets things out with the `show` tool, which every session
`keywork serve` runs carries: a plain conversation, a creature's conversation, a delegated child
and a chore run alike (with `shown`, which lists what is out and where it stands, `arrange`, which
places what it has outside, and `withdraw`, which takes back what it set out). The keeper's own
openings from inside a setting or a thread (a file from a
diff, a test from a file, a link) arrive the same way, through `POST /show`, so every surface
agrees on the trail. It is IDE control: it arranges the console's own space around the conversation, never
the computer, and it changes nothing in the world, so it asks no permission and spends the keeper's
attention instead. While quiet hours or do not disturb hold (`notifications.quiet`), a creature's own
`show` sets things out beside the conversation as cards, with no `where: "outside"`, seat or size and
a rung no higher than `card`, and its `arrange` moves nothing, so nothing rises by itself while the
keeper is away; what the keeper opens still rises (since contract 1.41). While the app has said the stead is behind his other work (`PUT /show/front` with `front: false`, since contract 1.44), a creature's own `show` sets out nothing new: what it shows waits ready on its feed item (`show.ready`, `GET /feed`) until the keeper presses the item, and a thing already out that is shown again changes in place as before; its `arrange` moves no window (a layout, `back`, `rest`) and says why, while marks, signals and small moves still reach the windows that are out, and a scene it sets out waits ready the same way. A bound project's runtime holds its own threads' windows by what it was told, so a console that draws a project's windows tells that runtime too. The record lives on the server, not in a pane
(`adr.keeper-facing-items-come-from-the-wire-never-a-pane`): `GET /show` seats every setting still
out on a cold start, and a client follows this event and `show.settled` after that. Unlike the
process-level events above, both are scoped to a session: the envelope's `sessionId` is the thread
that set the setting out. What a console does with a setting, and the rung it actually uses, is its
own decision from context (its yard, under either profile), as a beat's play or hold is; the server
only carries the proposal. Since contract 1.27.

A setting belongs to its creature when the session has one, and to its thread otherwise. Showing
the same thing again (the same owner, `what.kind` and `what.ref`) replaces the earlier setting:
`show.settled` with `outcome: "withdrawn"` and `by: "creature"` for the earlier one comes first,
then `show.proposed` with a new id that names the earlier one in `replaces`. An owner sets out at most a hundred settings an hour, replacements
included; the tool answers the hundred-and-first with a sentence, as creature mail answers its limits,
and nothing fires.

Settings are kept for the workspace on disk, in the node's state beside its chores
(`~/.keywork/node/workspaces/<identity>/show/settings.json`, replaced atomically on every change), so
they outlive a console reconnecting, a server restart, a parked workspace waking and a workspace
re-trust. Live and pinned settings come back exactly as they were, with their ids, times, `from`,
`origin` and `replaces`; nothing settled is kept, so the file holds only what is still out. When the
server starts, a live setting whose `until` time passed while it was stopped, a live `rests` setting
(a stopped server is a rested thread) and a live setting whose session no longer exists are withdrawn
with no `show.settled`, since no console was listening; a console cold-starting from `GET /show`
simply does not see them. A pinned setting always comes back, and a live timed one still ahead is
withdrawn by `time` when its time comes, as before. The hourly limit counts what an owner set out
before the stop while it is still inside the hour, so a restart is no way around it. A kept file that
cannot be read is moved aside to `settings.json.unreadable` and the server starts with none, saying
so in one line of its log.

Every setting has a lineage (since contract 1.28). `from` names what it grew from: a setting still
out when it was set out, or a session, or `null` for one that starts a trail of its own. The tool
takes `from` only when it names a setting of the same owner, the calling thread, a thread that
thread delegated, or any thread of the same creature, and answers anything else with a sentence;
every answer of the tool names the new setting's id, so the model can grow the next one from it.
A replacement keeps its predecessor's `from` unless the call names another, and names the
predecessor in `replaces`, so a client moves whatever grew from the old id onto the new one. The
engine never withdraws a setting because the one it grew from was withdrawn or answered: folding a
trail is the console's decision. `origin` says whose hand set
it out: `creature` for the model working a session, with or without a creature, and `keeper` for an
opening through `POST /show`. A keeper's opening takes the thread and the creature of what it grew
from, proposes `unfold`, carries an empty `why` and `until: "seen"`, passes no gate and never counts
toward the hourly limit. Opening the same thing again replaces the earlier setting of that owner, so
its `show.settled` says `by: "keeper"`. A 1.27 server sends none of the three fields; a client
reads their absence as `from: null`, `origin: "creature"` and `replaces: null`.

A setting may name the size it opens at (since contract 1.29). `size` is `readable` or `working`,
absent when the session named none. It is honoured the first time the setting opens and never
re-applied, and the console may still show less. A replacement keeps its predecessor's `size` unless
the call names another; a keeper's opening carries none. A 1.28 server sends none; a client reads its
absence as the console's own choice. What became of a setting is also told to the session that set it
out, once, at the start of its next model request (the keeper's and the clock's settlements only,
never its own withdrawals or replacements and never anything the keeper opened); that note is
engine-internal and adds nothing to this stream.

When `show` sets out a single pane beside the conversation with an opening size, its answer confirms
the recorded rung, opening size and id. This includes values kept from an earlier showing. The app
decides how much to show. No separate `arrange` call is needed to request that size. A window outside,
a pane held for the keeper's return and a refused request keep their own replies.

A setting may stand outside the console window, in a pane of its own (since contract 1.33). `where`
is `beside`, today's behaviour and what its absence means, or `outside`. Outside, the console gives a
session's panes a stage: the free area beside the console when there is one, otherwise the far side
of the console, otherwise the whole display. The stage is a 12 by 12 lattice, and `seat` is a
rectangle on it, `{ x, y, w, h }` in whole twelfths with `x + w` and `y + h` at most 12, never
pixels; a setting outside with no `seat` leaves the place to the console. The tool takes a seat by
name (`full`, `left-half`, `right-half`, `top-half`, `bottom-half`, `left-third`, `middle-third`,
`right-third`, `left-two-thirds`, `right-two-thirds`, `top-left`, `top-right`, `bottom-left`,
`bottom-right`, and the plain ways of saying them), as lattice lines (`columns 4 to 8, rows 0 to 6`)
or as the rectangle, and the engine expands and checks it before anything is stored or sent, so the
wire only ever carries the rectangle. The console turns a seat into a window rectangle with its own
gap and may correct it. `weight` is `lead`, `support` or `aside`: who should have the large seat when
several stand together. `from` is also choreography outside: a setting whose `from` names a setting
that stands outside arises from that pane, and with `weight: "lead"` it drills in, taking the larger
seat while its parent steps down beside it until the setting is withdrawn. `mood` is `calm`, `brisk`,
`eager`, `playful` or `urgent`: how the pane arrives, motion only, which the engine carries without
judging and the console may ignore. `size` gains `card`. A replacement keeps where its predecessor
stands and its `weight` unless the call names others; `mood` belongs to one arrival and is never
carried over. `why` is empty when the session gave none. One owner has at most twelve settings
standing outside at once, and the tool answers the thirteenth with a sentence. A 1.32 server sends
none of these fields; a 1.32 console ignores them and sets everything beside the conversation.

| Field | Type | Meaning |
|---|---|---|
| `setting.id` | `string` | The setting, named in `POST /show/{id}/answer`. |
| `setting.creature` | `string \| null` | The creature's slug, or `null` for a session with no creature. A thread a bound project's runtime runs for a creature of the stead's home is that creature's: the setting carries its slug, the temperament it is in now (its `manner`, since contract 1.41) is the mood when it names none, and the limits it counts against are the creature's own on that runtime (since contract 1.40; before, such a thread set out as no creature). |
| `setting.sessionId` | `string` | The thread that set it out. A delegated child sets out on its parent's thread, so the setting follows the thread the keeper sees. A keeper's opening sits on the thread of what it grew from. |
| `setting.what` | `{ kind, ref, title? }` | `kind` is `"file" \| "diff" \| "report" \| "thread" \| "chore" \| "url" \| "note" \| "pane"`; `ref` is the workspace path, change-set id, report id, session id, chore id, url, or the note's own words (at most 2000 characters); `title` is absent when none was given. Since contract 1.34 a `"pane"` is one of the console's own panes, and its `ref` is that pane's name: `"sessions"`, `"arcs"`, `"files"`, `"context"`, `"memory"`, `"needs-you"`, `"permissions"`, `"mcp"` or `"workspaces"`, and since contract 1.38 also `"workshop"`, `"mills"`, `"parcels"`, `"bots"`, `"campaigns"`, `"themes"`, `"posture"`, `"stead"`, `"terminal"` or `"screen"`. A session may name it in other words; the name here is always one of those. A `terminal` or `screen` acts on the keeper's machine, so the `show` that sets one out asks the keeper every time (`gate.ask` with `rule: "always"`) and nothing is proposed unless they allow it. |
| `setting.place` | `object` | Where in the stead the setting rises from, and where it goes back to when it leaves: `{ kind: "workshop", creature }`, `{ kind: "porch" }`, `{ kind: "store" }`, `{ kind: "mill" }` or `{ kind: "project", creature, directory }` with `directory` an absolute path. The session names it in its own words with `show`'s `from` (my workshop, the porch, the storehouse, the mill, a project or folder you have worked in by name or path, another creature's workshop). A project is this workspace or, since contract 1.39, a folder in the creature's worksites (`GET /creature-worksites`), named by its path or by its folder name when no other of that creature's places shares the name; `creature` is the creature whose worksite it is and `directory` that worksite's `directory`, so a console finds the building by it. Naming a place grants nothing and reads nothing from the folder. Left unnamed it is the creature's own workshop, the porch for a session with no creature and for a local agent over a creature's MCP server, and the place of what it grows from when `from` names a setting that is out. In a thread a bound project's runtime runs for a home creature it is that creature's project place, `{ kind: "project", creature, directory }` with `directory` the worksite the thread most recently worked in (the row `GET /creature-worksites` at home carries with that project's id), or the thread's own directory before it has worked in one (since contract 1.40). A replacement keeps its place unless it names another; a keeper's opening takes the place of what it grew from. Settings kept from before take their owner's default on load. Since contract 1.38; a 1.37 server sends none, which a client reads as the creature's workshop. |
| `setting.placeChosen` | `"named" \| "belongs"`, optional | Why `place` is that place, so a console can tell a place that means something from the default. `named`: the session named it with `from` (a place word, a project or folder, another creature's workshop, and also its own workshop or the porch said outright), or the thing came out of a kept scene that has a place. `belongs`: the engine found the thing's own place without being told: a `file` whose path lies inside a folder the creature works in other than this workspace (the folders `GET /creature-worksites` lists) rises from that project, `{ kind: "project", creature, directory }`; whatever a chore's run sets out, and any `chore`, from the porch; the `mills` pane from the mill; and whatever a thread in a bound project's runtime sets out from that project. A named place wins over the one a thing belongs to. Absent when `place` is only the default: the creature's workshop, or the porch for a session with no creature and for an agent over a creature's MCP server. A setting that grows from another takes its parent's `placeChosen` with its place, a creature's replacement that names no place keeps the one it replaces, and a keeper's opening takes that of what it grew from. Since contract 1.43; an older server sends none. |
| `setting.rung` | `"lantern" \| "card" \| "unfold" \| "stage"` | The rung proposed, `card` unless the tool call asked otherwise. A console may use a lower one; the glyph is rung zero and never proposed. |
| `setting.why` | `string` | One sentence for the card, at most 200 characters; empty for a keeper's opening and, since contract 1.33, when the session gave none. |
| `setting.at` | `string` | When it was set out (ISO 8601). |
| `setting.until` | `"seen" \| "rests" \| string` | When it goes: once the keeper has seen it (the default), when its thread rests (`rests`), or at an ISO 8601 time. |
| `setting.state` | `"live"` | Always `live` here; `GET /show` also serves `pinned`. |
| `setting.from` | `string \| null` | The id of the setting or the session it grew from, or `null` for one that starts a trail. Since contract 1.28. |
| `setting.origin` | `"creature" \| "keeper"` | `creature` for what the model working a session set out, `keeper` for the keeper's own openings through `POST /show`. Since contract 1.28. |
| `setting.replaces` | `string \| null` | The id of the setting this one replaced (the same owner and the same thing, whoever set either out), withdrawn just before by the `show.settled` that precedes this event; `null` when it replaced nothing. Since contract 1.28. |
| `setting.size` | `"card" \| "readable" \| "working"`, optional | The size the session proposed it opens at; absent when none was named. Honoured the first time it opens, and a console may still show less. A keeper's opening carries none. Since contract 1.29; `card` since 1.33. |
| `setting.where` | `"beside" \| "outside"`, optional | Where the session asked for it: beside the conversation, or outside in a pane of its own. Absent means `beside`. Since contract 1.33. |
| `setting.seat` | `{ x, y, w, h }`, optional | The seat asked for on the stage's 12 by 12 lattice: `x` and `y` from 0 to 11, `w` and `h` from 1 to 12, `x + w` and `y + h` at most 12, all integers. Only with `where: "outside"`; absent when the console chooses. Since contract 1.33. |
| `setting.weight` | `"lead" \| "support" \| "aside"`, optional | Who should have the large seat when several stand together. With a `from` that stands outside, `lead` drills in. Since contract 1.33. |
| `setting.mood` | `"calm" \| "brisk" \| "eager" \| "playful" \| "urgent" \| "decisive" \| "tentative"`, optional | How the pane arrives, motion only; absent means the console's own way. `decisive` moves everything at once and lands firmly; `tentative` moves one pane at a time with pauses and lands lightly. Since contract 1.33. |
| `setting.mark` | `string`, optional | A word or two, at most 24 characters, the session asked the keeper to read on the setting for as long as it is out (`chosen`, `draft`, `done`); absent when it has none. A replacement keeps it unless it names another, and `show.changed` follows a change. Since contract 1.33. |
| `setting.markTone` | `"good" \| "caution" \| "bad"`, optional | The tone the mark is drawn in; absent means neutral, and it is only ever present with a `mark`. The session gives it with `show` or `arrange` in other words too (success, warning, error); a console draws it in its own palette and never in the critical red. A new mark without a tone is neutral, and a replacement that names no mark keeps the tone. Since contract 1.38. |
| `setting.agent` | `{ name?, color? }`, optional | Present when an agent outside the session set this out through a creature's MCP server; `name` is the name its client gave, at most 40 characters, and is absent when it gave none. `color` is `cyan`, `magenta`, `green`, `yellow` or `blue` (never red, which a console keeps for errors): the engine gives each agent name one colour, picks a free one while one is free, and keeps it for that name while the server runs and across a restart for as long as one of its settings is kept, so a console draws the agent's square in it. The setting is still the creature's (`origin: "creature"`, the creature's limits, the creature may withdraw it), and a console marks it as the agent's rather than the creature's. Since contract 1.33. |
| `setting.signal` | `"needs-you" \| "critical"`, optional | How much the setting wants the keeper, which a console draws as an outline: `needs-you` (amber) when the session's work waits on the keeper's answer, `critical` (red, and nothing else in a pane's chrome is red) when something is broken or about to be lost. Absent when it has none. The session raises it with `show` or `arrange` and may say it in other words; the wire carries only these two. A `critical` is raised only with a `why` the session gives, which becomes the setting's `why`; only on a setting the raiser set out itself; at most one at a time for the creature or thread and one for each agent; and it holds the setting out until the keeper has seen it, so its `until` becomes `seen`. Only the one who set the setting out, or the keeper through `DELETE /show/{id}/signal`, lowers a `critical`; a timer never does. An agent raising one is written to the audit with its reason. A replacement keeps the signal unless it names another, and `show.changed` follows a change. A console may also draw its own marks (a new arrival, a pane waiting on a question) that never reach the wire. Since contract 1.35; an older server sends none. |
| `setting.theme` | `string`, optional | The theme the session gave the setting, other than the keeper's own: `twin`, the light or dark counterpart of the theme the setting would otherwise have (that theme's `pair` in `GET /themes`), or the name of a theme `GET /themes` serves (at most 64 characters). Absent when it has the keeper's own theme. The session gives it with `show` or `arrange` and gives back the keeper's own with `arrange` (`own`); a name the server does not serve is refused in the tool's words and never reaches the wire. Only the things a session sets out take one (a `file`, `diff`, `report`, `thread`, `chore`, `url` or `note`); a `pane`, one of the app's own, keeps the keeper's theme and never carries `theme`. It is how the setting looks, not how much it wants the keeper (`signal` says that). A replacement keeps it unless the session names another, a setting taken back into its feed item keeps it, a kept scene does not (as it keeps no `mark` or `signal`), and `show.changed` follows a change. A console shows it as the keeper allows (`PUT /show/theme`). Since contract 1.45; an older server sends none, which a console reads as the keeper's own theme. |
| `setting.themeBy` | `"creature" \| "keeper"`, optional | Who chose the setting's theme: `creature` with a `theme`; `keeper`, with no `theme`, once the keeper has turned it over or given it a theme themselves (`DELETE /show/{id}/theme`). From then on the session's `theme` on that setting, by `arrange` or by a replacing `show`, is not applied and its tool says so in one sentence, and a replacement keeps `keeper`; the console keeps what the keeper chose. Absent when nobody chose one, and on everything the keeper opens and everything set out anew. Since contract 1.45. |

### show.changed

A setting that is still out changed in place: the session set, changed or cleared its `mark` with
its `arrange` tool, or, since contract 1.35, raised or lowered its `signal` (with `arrange`, which
may also give it a new `why` with the signal), or the keeper cleared the signal through
`DELETE /show/{id}/signal`, or, since contract 1.45, the session gave it another theme or the
keeper's own again (`theme`, with `arrange`), or the keeper chose its theme through
`DELETE /show/{id}/theme` (`themeBy: "keeper"`). The payload is the whole setting as it now stands,
under the id it already had, so a client replaces the one it holds and keeps everything else about
it (its place, its rung, what the keeper has done with it). Nothing arrives and nothing leaves.
Scoped to the session that set the thing out, like `show.proposed`. Since contract 1.33; a 1.32
console ignores the event.

| Field | Type | Meaning |
|---|---|---|
| `setting` | `Setting` | The setting as it now is, with every field `show.proposed` carries. |

### show.settled

A setting moved, so a client updates or drops its card. The keeper's answers come through
`POST /show/{id}/answer`; the engine withdraws the rest on its own, and a session takes back what it
set out with its `withdraw` tool (`outcome: "withdrawn"`, `by: "creature"`), which refuses what the
keeper pinned or opened. Withdrawal only touches a
`live` setting: a pinned one stays out until the keeper unpins or dismisses it. What the server
withdraws as it starts, after a stop, settles without this event (see `show.proposed`). A setting that
settles takes nothing with it: the settings that grew from it stay out, and the payload stays
`{ id, outcome, by }`, since a client already holds the setting and its `from`, with `mood` added
when the session named how the pane should leave. Since contract 1.27.

| Field | Type | Meaning |
|---|---|---|
| `id` | `string` | The setting. |
| `outcome` | `"seen" \| "pinned" \| "unpinned" \| "dismissed" \| "withdrawn"` | `seen`, `unpinned` and `dismissed` take it out of the yard; `pinned` keeps it out until the keeper unpins or dismisses it; `withdrawn` takes it out without the keeper. |
| `mood` | `"calm" \| "brisk" \| "eager" \| "playful" \| "urgent" \| "decisive" \| "tentative"`, optional | How the pane leaves, motion only, when the session took it back with `withdraw`: the mood it named, else the temperament its creature is in now (its `manner`). Absent for every other settling and for a session with no creature that named none; absent, it leaves in the mood it arrived with. Since contract 1.33. |
| `by` | `"keeper" \| "creature" \| "time"` | `keeper` for every answer, for a live setting withdrawn because its session was removed (`DELETE /sessions/{id}`, or its creature removed), and for one a keeper's opening of the same thing replaced; `creature` when the model working the thread replaced it (a creature's, or a plain session's) or its `rests` thread came to rest (a turn ended with nothing queued); `time` when its `until` time came. |
| `ready` | `true`, optional | Present when the keeper took the setting back into its feed item (`POST /feed/{id}/take-in`): it leaves the screen as a withdrawal does, nothing is settled and the session is told nothing, and `show.ready` follows with the setting kept ready under the same id, to come out again at his next press. Since contract 1.44. |

### show.ready

A setting is kept ready on its feed item and is not out: the creature set it out while the stead was
behind (`PUT /show/front` with `front: false`), so it waits for the keeper's press, or the keeper took
it back in. The payload is the whole setting, `state: "ready"`, under the id it keeps when it comes
out again (`POST /feed/{id}/set-out` fires `show.proposed` with that id). `GET /show` lists only what
is out; ready settings are reached through `GET /feed`, survive a restart beside the settings that
are out, count against the creature's settings an hour when it made them, and never against twelve
outside at once. The creature's `withdraw` may still take one back (`show.settled`), and showing the
same thing again replaces it. Scoped to the setting's session, like `show.proposed`. Since contract
1.44.

| Field | Type | Meaning |
|---|---|---|
| `setting` | `Setting` | The setting as it waits, with every field `show.proposed` carries and `state: "ready"`. |

### show.arranged

The model working a session asked the console to arrange panes it has outside, with its `arrange`
tool. Like the two events above it is scoped to a session: the envelope's `sessionId` is the thread
that asked. `panes` only ever names settings that owner set out itself and that are still out, in
the order the model gave; the engine answers anything else with a sentence and nothing fires. At
most one of `shape`, `relation` and `seats` says how: a shape by name, a hint of how the panes
relate that leaves the shape to the console, or a seat for each pane composed outright, any sizes in
any combination; with none of them the console chooses. A setting named here that still stands
beside the conversation is moved outside by the arrangement, and the record follows: `GET /show`
then serves it with `where: "outside"` and the seat it was given, or with none when the console was
left to choose. The console snaps what it is given to the lattice, keeps it on the display, skips a
pane the keeper has placed since the session last placed it, never takes focus, and says what it
did in its placements report. An owner has at most twelve settings outside at once and a session
arranges at most twelve times a minute; the tool answers past either with a sentence. Since
contract 1.33; a 1.32 console ignores the event.

Since contract 1.43 an arrangement may also carry `gestures`, small moves the model asked for by
name with the tool's `gesture`, which the console plays on those windows. An `arrange` that asks
only for small moves (alone, or with a mood, a mark or a signal) still fires `show.arranged`, with
`panes` empty and no `shape`, `relation`, `seats`, `lead`, `side`, `over` or `rest`: nothing is
re-seated, nothing moves outside, `back` does not count it, and the tool answers at once without
waiting for a placements report, so a console need not send one. The engine keeps no record of an
arrangement in a session's journal, so opening or resuming a session never fires `show.arranged`
again and no copy of it carries `replay: true`; a client meets one a second time only by resuming
`/events` from an earlier id, when it comes with the `id` and `ts` it had.

| Field | Type | Meaning |
|---|---|---|
| `arrangement.id` | `string` | Minted by the engine; the console names it in the placements report that answers it. |
| `arrangement.creature` | `string \| null` | The creature's slug, or `null` for a session with no creature. |
| `arrangement.sessionId` | `string` | The thread that asked. |
| `arrangement.at` | `string` | When it was asked (ISO 8601). |
| `arrangement.panes` | `string[]` | Setting ids, in the order the model gave; never empty, except in an arrangement that only asks for small moves, where it is empty and `gestures` is present (since contract 1.43). |
| `arrangement.shape` | `"grid" \| "columns" \| "rows" \| "lead-and-cards" \| "lead-and-stack" \| "split" \| "board"`, optional | Equal seats; tall panes side by side; wide panes stacked; one large pane with the rest as cards around it; one large pane beside a column of the rest; two large panes side by side with the rest as cards beneath; columns of cards, for tasks. |
| `arrangement.relation` | `"sequence" \| "alternatives" \| "tasks" \| "notes"`, optional | How the panes relate, leaving the shape to the console. |
| `arrangement.seats` | `{ id, seat }[]`, optional | A seat for each pane the model placed itself, `seat` as in `show.proposed`; every `id` is among `panes`. |
| `arrangement.lead` | `string`, optional | The setting, among `panes`, that should have the large seat. |
| `arrangement.side` | `"left" \| "right" \| "top" \| "bottom"`, optional | Where the large seat stands when the console lays the panes out, the rest taking the other side; absent means left. Never with `seats`. |
| `arrangement.over` | `"room" \| "display"`, optional | `room`, the default, arranges on the stage; `display` takes the whole work area, console included. |
| `arrangement.mood` | `"calm" \| "brisk" \| "eager" \| "playful" \| "urgent" \| "decisive" \| "tentative"`, optional | How the panes move into it, motion only: the mood the call named, else the temperament the creature is in now (its `manner`), as for `setting.mood`. Absent only for a session with no creature that named none. |
| `arrangement.gestures` | `{ id, name }[]`, optional | Small moves the model asked for by name, one for each window it named: `id` is a setting the owner set out itself that is still out, beside the conversation or outside, and need not be among `panes`; `name` is `nudge`, `nod`, `shake`, `hop`, `lean`, `settle` or `breathe`. Absent when none was asked. The console plays each as it can and may let one go (the keeper is working in that window, or it is already moving); nothing reports whether one played. Since contract 1.43. |
| `arrangement.rest` | `"beside"`, optional | Present when the session's other panes outside, the ones `panes` does not name, should step back beside the conversation as cards, still out, so the named panes stand alone. Absent, a console leaves them as its arrangement finds them. |

The console answers through `PUT /sessions/{sessionId}/settings/placements`, authenticated like the
`/show` routes, with `{ stage, placements, arrangement? }`: the whole current picture for that
session, replacing its last report. `stage` is `{ room, cardsAcross, cardsDown, consoleMaximised }`,
where `room` is `beside` (the free area beside the console), `over` (its far side) or `display`, and
the two counts are how many card-size panes fit side by side and one above another. Each placement
is `{ id, where, seat?, by }`: `where` is `beside`, `outside` or `inside` (the keeper brought the
pane into the console), `seat` is where it stands outside, and `by` is who put it there last,
`creature`, `keeper` or `console`. `arrangement` is `{ id, said }` when the report answers an
arrangement, `said` being one or two plain sentences on what was done and what was corrected. A
console sends a report after an arrangement has played, after a session's pane arrives or leaves,
and after the keeper moves, resizes, re-deals, brings inside or sends outside one of them, coalesced
so a drag does not flood the server. The server answers 204, keeps the latest report of each session
in memory only, and fires no event. The reports are what the tools speak from: `arrange` waits about
a second and a half for the report naming its arrangement and answers with where everything now
stands and what the console said, or says the arrangement was asked for and that `shown` will tell;
`show` waits the same way for a setting it put outside; `shown` gives each setting's `where`, its
`seat` outside and `by`, and the stage once. At the start of its next model request a session also
hears, once, what the keeper has done to its panes since it last looked: moved or resized, brought
inside, sent outside, or re-dealt when three or more changed seats.

### workspace.changed

Files in the workspace changed on disk, whoever changed them: a person in an editor, a build, a
`git checkout`, or the agent. A client rereads what it shows from those paths, so a pane
follows an edit made outside keywork as it follows `changes.updated`. Changes are gathered for
300 ms and announced together, so a burst is one event. `.git/`, `node_modules/` and whatever
`.gitignore` or `.keyworkignore` hides are left out. `keywork serve` watches its workspace
while it runs, with the operating system's whole-tree watch on Windows and macOS; on other
platforms it never fires, because following every folder one by one costs too much on a
large repository. Since contract 1.32.

| Field | Type | Meaning |
|---|---|---|
| `paths` | `string[]` | The changed paths, relative to the workspace root with `/` separators, sorted. A folder can appear beside the files that changed in it. |
| `truncated` | `boolean` | More than 200 paths changed in the burst and only the first 200 are listed; a client rereads everything it shows. |

## Turn facts and journal-only entries

When a turn settles, under `keywork serve` and in the terminal alike, after its messages, the
session log gains a `custom` entry with `customType: "turn_facts"` that freezes what the turn
did, so a ledger reads the same after a restart and never recounts a turn against today's
working tree. Both write the same shape (since contract 1.7 the terminal's facts carry
`session` too):

| Field | Type | Meaning |
|---|---|---|
| `prompt` | `string` | The id of the turn's prompt entry. |
| `checkpoint` | `string`, optional | The tree checkpointed before the turn's first change; absent when the turn changed nothing or checkpoints are off. A store reading the log puts it back on the prompt entry as `checkpoint`, the field a prompt written at settle time carries itself. |
| `settled` | `string`, optional | The tree when the turn settled, present with `checkpoint`. |
| `files` | `{ path, added, deleted }[]` | What changed from `checkpoint` to `settled`: the turn's own files, empty when it changed nothing. Other sessions working at the same moment can land in it. |
| `session` | `{ files, added, deleted }`, optional | The session's net change at that moment over every file its turns touched, the figure the desk row shows after a restart. |
| `outcome` | `"completed" \| "interrupted" \| "failed" \| "shutdown"`, optional | How the turn ended, written under `keywork serve` since contract 1.32: `interrupted` when an abort or a steer stopped it, `shutdown` when the server shut down while it ran. Absent in facts the terminal or an earlier release wrote. |
| `error` | `string`, optional | The message a `failed` turn failed on. |
| `madeWay` | `true`, optional | What the turn's live `turn.interrupted` carried as `madeWay`, written under `keywork serve` beside `outcome: "interrupted"` since contract 1.49: the turn ended only to make way for a steered prompt. Absent on every other ending, and on a turn the server shut down in, which is recorded as `shutdown`. |
| `delivery` | `string \| null`, optional | What the turn's live `turn.completed` carried as `delivery`, written under `keywork serve` since contract 1.41: the id of the delivery a completed turn of a creature's conversation, thread or project thread made, or `null` when it made none. Absent wherever that event carries none. |

While a turn runs under `keywork serve`, a `custom` entry with `customType: "turn_progress"` says
where it stands, so a turn the engine is killed in can be read and carried on. It is written as the
turn opens and again at its first change, each time whole; the latest for a prompt holds (since
contract 1.41):

| Field | Type | Meaning |
|---|---|---|
| `prompt` | `string` | The id of the turn's prompt entry. |
| `carries` | `string[]`, optional | The prompts of the earlier turns this one carries on: a turn the engine stopped in while a question waited, whose answer started this turn, and any turn that one carried on in turn. Its delivery lists every file they changed together. |
| `wrote` | `true`, optional | The turn ran a tool that writes. |
| `checkpoint` | `string`, optional | The tree checkpointed before the turn's first change, put back on the prompt entry as `checkpoint` as `turn_facts` does. |

When a session the engine died in is next opened, every call of its last assistant message that
has no result gets one, which the model reads: the waiting-through-the-stop line for a call whose
question is still carried, `stopped: the engine stopped while this call was running, so it may
have done some or all of its work. Look at what it changed before you make it again.` for a call
the gate had let through, and `not run: the engine stopped before this call ran, so it changed
nothing.` for the rest. Then the cut turn (a `turn_progress` and no `turn_facts`) gets its
`turn_facts` with `outcome: "shutdown"` and the files it changed from its checkpoint to that moment.

Snapshots never take in `node_modules` or `.git`, and gitignored files stay out unless an
earlier snapshot already held them; an existing checkpoint store forgets its index once, the first
time this release opens it, so dependency trees it took in before drop out. A restore never writes
them back either: restoring a checkpoint taken before the exclusion leaves every `node_modules`
and `.git` directory as it is now (since contract 1.7).

Some entries exist only as evidence and never reach the model: the `custom` entries for
`permission_ask`, `permission_decision`, `context_injection`, `memory_decision`, `shell_reset`,
`session_grants`, `turn_facts`, `turn_progress`, `keywork.creature`, `keywork.creature.report` and
`keywork.creature.talking-choice`. The last is in a creature's conversation: `{ "choice": "inherit" }` or
`{ "choice": { "provider", "model" } }`, the creature's model for talking (`models.strong`) that the
conversation follows, written when the conversation opens and whenever it moves. Before each prompt the
engine compares the creature's `strong` with the latest one; when they differ the turn talks on the new
choice, with a `model_change` entry, so the keeper's latest choice wins (since contract 1.41). A session a creature owns carries, right
after its `binding` entry (`{ bot: <slug> }`, the same entry a plain bot session writes), one
`custom` entry `{ "type": "custom", "customType": "keywork.creature", "data": { "creature":
"pip", "kind": "conversation" } }`, where `kind` is `conversation` (the one session the keeper
talks to), `thread` (a task the creature opened), `routine` (a routine run) or `child` (a
sub-agent under a thread; its parent is the session header's `spawnedBy.sessionId`). The entry
is written once and never changes; a session is claimed by one creature as one kind (since
contract 1.8). `GET /sessions/{id}/entries` lists their ids under
`journal` so a tree or a transcript can leave them out or fold them into the row they explain,
and the HTML export leaves them out. A client goes by `journal` rather than its own list of
kinds, so a kind added later needs no client change. Since contract 1.6.

A finished thread reports to its creature's conversation as one `custom` entry
`{ "customType": "keywork.creature.report", "data": { "text", "origin" } }` with `origin`
`{ kind: "creature", creature, thread }`: one line, never a prompt, never in the model context,
so no turn starts. The same write emits one `extension.notice` from the `creature` extension
(`detail: { origin, entryId }`) for a console that is watching, and `GET /sessions/{id}` lists
every such entry under `reports` (`{ index, entryId, at, text, origin, kind? }`) so a console that
reloads draws the same line again. Since contract 1.10.

A frame is the same entry with `"kind": "frame"` in its data, written by `POST
/sessions/{id}/inject` with `frame: { creature }` right before the prompt it frames: the text is
the prompt the creature answers (it is in the model context and starts a turn whose
`turn.started` carries the creature origin), never a keeper prompt. Its notice carries
`detail.kind: "frame"`, its mark `kind: "frame"` with the prompt at `messages[index]`, so a
transcript draws the creature line in the prompt's place; a report has no `kind`.
The session takes the creature's name as its title until the creature's first reply titles it.
Since contract 1.11. The keeper's answer to a question that waited through a stop is written the
same way in any session, a creature's or not, with `origin` `{ kind: "answer", callId, tool,
verdict, reason?, note?, answers? }` (see `turn.started`): a client draws it from those fields, never as
the words the creature is told, and never as the keeper's typed words (since contract 1.41).

The keeper's review of a thread's delivery lives on the same session as journal-only entries. A
verdict on one hunk of the diff `GET /sessions/{id}/changes` shows is one `custom` entry
`{ "customType": "keywork.review.verdict", "data": { path, header, digest, verdict } }`, written
by `POST /sessions/{id}/changes/verdicts`: `path` the changed file, `header` the hunk's unified
range line (`@@ -a,b +c,d @@`), `digest` eight hex characters over the hunk's removed and added
lines (the stable reference a quote in the thread carries as `hunk <digest>`, so the verdict
follows the hunk when an earlier one is dropped and its line numbers move), and `verdict` one of
`keep`, `drop`, `ask`. Never a prompt, never in the model context, so no turn starts. The same
write emits one `extension.notice` from the `review` extension, `message` the trail line a
transcript draws (`<verdict> · <path> <header> · hunk <digest>`) and `detail: { verdict, entryId }`
with `verdict` the whole mark, so a watching console moves its marks and its conversation at
once. `GET /sessions/{id}/changes/verdicts` lists the trail oldest first, the same hunk as many
times as it was judged (the last word stands; a client folds by `path` and `digest`), and
`GET /sessions/{id}` lists the same marks under `verdicts` (`{ index, entryId, at, path, header,
digest, verdict }`, `index` as `reports` count it) so a reloaded transcript draws the trail where
it fell. A verdict of `ask` parks the hunk as something waiting on the keeper until a later `keep`
or `drop` on the same `path` and `digest`; a console counts those open asks as needs-you items.
Talking to the diff is not an entry of its own: the console quotes the hunk and its reference
into an ordinary keeper prompt on the thread. Since contract 1.18.

A message from another creature (`POST /mesh/messages`) is a report too: one line `Message from
<sender> on <machine>: <text>` in the receiving creature's conversation (`Message from <sender>:`
when both live on one machine), with `origin` `{ kind: "creature", creature: <sender>, thread:
<message id>, node, machine }`, `node` the sender's StableID as WhoIs named it and `machine` its
name. Like any report it is never a prompt and never in the model context, so it starts no turn
and cannot approve, grant, configure or run anything. Since contract 1.16.

Under `keywork serve` a session's grants persist through the same `session_grants` entry the
terminal writes: every grant, quiet grant and revoke appends a snapshot `{ rules }` of what the
session now holds, and reopening the session (after a restart too) adopts the latest one, so a
revoke stays revoked. `GET /permissions` lists the sessions open in the process; a session's
journaled grants come back when it reopens. Since contract 1.7.

`POST /sessions/{id}/undo` and `/restore` write a `custom` `restore` entry at the rewound leaf,
`{ turn?, from, files, redo }`: `from` is the leaf before (where a redo goes back to), `files`
the checkpoint the files went back to (`null` when none moved), `redo` the snapshot taken just
before they did (`null` likewise), and `turn` the restored turn on a restore. `POST /redo`
writes `restore-undone { restore }` naming it. A session reopened on an unsettled `restore`
(nothing sent since) comes back with the undo staged, so `redoable` is true and `POST /redo`
puts the files back from `redo` even after a server restart. The terminal writes the same pair,
so either host can redo what the other staged. Since contract 1.7; an earlier `restore` entry
with moved files and no `redo` is not offered again.

If `POST /redo` cannot read the staged checkpoint, the transcript stays rewound and the log
keeps the same `restore` entry active. Make the checkpoint available again and retry before
sending another prompt. The retry also works after a restart.

A restore under `keywork serve` is scoped to the session's own files. `POST /undo` and `POST
/restore` (its default `scope: "session"`) put back only the paths this session's turns changed
from the restored turn on, as their `turn_facts` record them, and leave every other path as it
is on disk: a file the keeper created and an edit to a file no turn touched both survive.
`POST /restore` with `scope: "everything"` puts the whole workspace back to the checkpoint as
before. A scoped restore entry carries `paths: string[]`, the paths it put back from `files`;
`POST /redo` puts exactly those paths back from `redo`, after a restart too, so files written
since the restore stay. An entry without `paths` restores and redoes the whole tree. The answer
to `POST /restore` echoes `scope` and lists in `files` only what moved. `GET
/sessions/{id}/restore?turn=N&scope=session|everything` lists every file that differs from the
checkpoint, each `{ path, added, deleted, touched, goesBack }`: `touched` when a turn of this
session from turn N on changed it, `goesBack` when a restore with that scope would put it back
(`touched` itself under `session`). A file another session or an edit outside keywork changed
while one of this session's turns was running lands in that turn's facts and counts as touched.
Since contract 1.32; before, every restore put the whole workspace back.

## Memory flush entries

A memory flush is not a prompt. Since contract 1.7 it is written as a `custom_message` entry
with `customType: "memory_flush"` whose `content` is the prompt keywork sent (it still opens with
`Context is nearly full and will soon be compacted.`), followed by the model's reply as an
`assistant` message entry. The model sees the same exchange as before, but the flush starts no
turn: turn ordinals (`turn_facts`, `POST /sessions/{id}/restore`, `GET /sessions/{id}/restore`)
count prompts only, and a log written before 1.7, where the flush prompt is a plain `user`
message, is counted the same way. `GET /sessions/{id}` marks each flush in `flushes` as
`{ index, entryId, facts }`: `messages[index]` is the flush prompt, `messages[index + 1]` the
reply, and `facts` the lines the reply kept (empty when it answered `NO_REPLY`), so a client
draws `memory flush · 3 facts kept` without matching text. A replay skips the pair.

`GET /sessions/{id}` also says where context edits sit, in `edits`, each `{ index, entryId,
role, kind, text }`: `entryId` and `role` name the edited message, `kind` is `forgotten` (the
message left `messages`; `index` is where it sat, before the message that now follows it) or
`rewritten` (it is `messages[index]`, carrying the replacement), and `text` is its own text
before the edit (empty for a tool result). A client places a forgotten prompt at its turn from
`edits` alone.

`GET /sessions/{id}` also says how each turn ended, in `outcomes`, each `{ index, entryId,
outcome, error?, madeWay?, delivery? }`: `messages[index]` is the turn's prompt, `entryId` its entry, `outcome` the
`turn_facts` outcome, `error` a failed turn's message and `delivery`, on a completed turn, the
`turn_facts` delivery (since contract 1.41), so a client that replays a transcript from here puts it
on the turn's replayed `turn.completed` as the live event had it. An interrupted turn carries
`madeWay: true` when its live `turn.interrupted` did (since contract 1.49), so a transcript read
again does not show work that only made way for a steered prompt as stopped. A turn the engine died in reads as `shutdown` the next time the session is read, so a client can
mark it interrupted and offer it again: its prompt with no reply and no `turn_facts`, or, since
contract 1.41, a turn with a `turn_progress` and no `turn_facts`, whose every message, tool call
and tool result up to the moment it stopped is in `messages`. What the turn had written before it
ended (partial text kept on a failure, an abort or a shutdown) stays in `messages`. The turn
still running, a turn compacted away and a turn settled before outcomes were kept carry no mark,
so a client treats a missing mark as unknown, never as a failure. Since contract 1.32.

## In-flight work and stopping gracefully

`GET /work` answers what is running or waiting from memory alone, so a client deciding whether
it may quit asks it without the session scan `GET /sessions` makes. `sessions` lists only the
sessions with something in flight:

| Field | Type | Meaning |
|---|---|---|
| `id`, `title` | `string` | The session. |
| `working` | `boolean` | A turn runs, settles or has a prompt in its queue: `working` on `GET /sessions`. |
| `queued` | `number` | Prompts waiting in its queue. |
| `asks` | `number` | Asks pending on it. |
| `children` | `number` | Delegated children its turn is running, and since contract 1.47 the helpers its agent program sent off that are still out, though its turn is over. |

The top-level `asks` and `children` count every pending ask and running child in the server.

`POST /shutdown` is the interrupt signal for a client that cannot send one; on Windows a
killed engine loses the turn it was running. It interrupts every running turn and records it
with the outcome `shutdown`, keeping its text. It sets every queue aside so no queued prompt
starts, and refuses every pending ask. The answer comes once all of that is written:
`sessions` lists `{ id, interrupted, setAside }` for each session that had something stopped,
with `setAside` in the `queue.changed` shape so a client can offer those prompts again, and
`asks` counts the refused asks. The process then closes its streams, removes its ticket and
exits, the same path an interrupt signal takes. From the call on, the server answers 503 to
everything but reads and `POST /shutdown` itself. A second call answers the same report. A
server that `keywork serve` did not start answers 503. Both routes since contract 1.32.

## SSE framing

`GET /events` answers `text/event-stream; charset=utf-8` with `cache-control: no-store`. The
first bytes are a comment line, `: connected`, so the client learns the stream is live
before any event exists. Every 15 seconds the server writes another comment, `: keepalive`,
so a client that has heard nothing for longer than that can tell a hung or vanished server from
a quiet one (since contract 1.7; parsers drop comments). Each envelope is one frame:

```
id: 42
event: turn.delta
data: {"id":42,"ts":"…","sessionId":"…","type":"turn.delta","payload":{…}}

```

`event:` repeats the envelope's `type` so `EventSource` listeners can subscribe per name;
`data:` is the whole envelope as one line of JSON. The stream closes when the server shuts
down or the client disconnects.

## Resuming with `Last-Event-ID`

The server keeps the last 1000 envelopes in a ring. A client that reconnects sends the last
`id` it saw as `Last-Event-ID: <n>` (decimal digits only; anything else is ignored and the
stream starts live). The server replays every retained envelope with `id > n`, then continues
live. `Last-Event-ID: 0` replays everything retained. When `n + 1` is older than the ring's
oldest envelope, the replay is preceded by a comment naming the loss:

```
: resumed with a gap, events 12 to 41 are gone
```

## Filtering with `?session=<id>`

`GET /events?session=<id>` keeps the envelopes whose `sessionId` equals the id **and** every
envelope with an empty `sessionId`, so a session pane still learns about process-level state
(`memory.inbox`, `surface.changed`) without a second stream. The filter applies to the
`Last-Event-ID` replay and to the live tail alike; ids are not renumbered, so a filtered
client resumes with the same `Last-Event-ID` it would send unfiltered. `diagnostics.published`
rides the session's bus and passes when its session matches. An empty `session=` is the same
as no filter.

## The one translation: `engine.error`

Every type but this one crosses the wire as `JSON.stringify(envelope)` with no per-type
code. `engine.error` carries an `Error` instance, which `JSON.stringify` would flatten to
`{}`. The server serializes every `Error` value anywhere in an envelope as

```json
{ "name": "Error", "message": "…" }
```

through one value-level replacer (`errorsAsPlainObjects` in `sse.ts`). No stack, no cause.
This is the only place the wire form differs from the in-process payload.
