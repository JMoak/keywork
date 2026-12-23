# Anthropic Guardrail Review (G2)

> The hard guardrail of record ([`../vision.md`](../vision.md), [`../../AGENTS.md`](../../AGENTS.md)):
> Anthropic is **API-key / Agent-SDK only**. No subscription-OAuth of any kind, no Claude Code
> client impersonation, no ported login flows. This checklist is executed against every diff
> that touches the Anthropic provider, and the result is recorded here. G1 does not ship
> without it.

## Scope of the reviewed diff (2026-09-03, G1 landing)

| File | Role |
|---|---|
| `packages/engine/src/providers/anthropic.ts` | `AnthropicProvider`: `POST <endpoint>/messages`, SSE assembly, `anthropicHeaders`, `anthropicVersion` |
| `packages/engine/src/providers/messages-wire.ts` | neutral format to Messages API request mapping |
| `packages/engine/src/inference/{types,adapters}.ts` | `anthropic-messages` protocol; API-key-only material rule |
| `packages/cli/src/inference/{builtins,connections,runtime}.ts` | the `anthropic` built-in, `/connect` target, verification headers |
| `packages/engine/src/pricing.ts` | Claude rate rows |
| `packages/shared/src/config/schema.ts` | `connections.<name>.protocol` accepts `anthropic-messages` |
| `scripts/guardrail-patterns.json` | three new deny patterns (see below) |

## Checklist

Every box is checked with the command that proves it and the result observed on the diff.

- [x] **Zero OAuth code paths for Anthropic.** No authorize URL, token exchange, refresh, PKCE,
  device code, or callback listener exists anywhere under the provider or its wiring.
  Evidence: `rg -i "oauth|pkce|code_verifier|refresh_token|authorize" packages/engine/src/providers/anthropic.ts packages/engine/src/providers/messages-wire.ts` returns nothing.
  In `adapters.ts` the only credential kind the protocol accepts is `api-key`; `bearer`
  material (the Codex sign-in shape) is refused by construction with
  `anthropic-messages authenticates with an API key and nothing else`
  (test: `adapters.test.ts` "refuses bearer material for anthropic-messages").
- [x] **Zero subscription endpoints or client-ID spoofing.** The only Anthropic host in the
  tree is `https://api.anthropic.com/v1` (`builtins.ts`), and the only paths appended are
  `/messages` and `/models`. Evidence: `rg "anthropic\.com|claude\.ai|claude\.com" packages/`
  lists `api.anthropic.com/v1` and the console key page `platform.claude.com/settings/keys`
  and nothing else. No client id constant exists; `check:guardrails` denies the known Claude
  Code client id, the `claude.ai` and `console.anthropic.com` OAuth routes, the OAuth token
  endpoint path, and OAuth token prefixes on every file in the tree.
- [x] **No headers imitating Claude Code.** The provider sends exactly `content-type`,
  `accept`, `anthropic-version: 2023-06-01`, `x-api-key`, plus any registration decorations
  the user configured. No `user-agent`, no `x-app`, no `anthropic-beta`. Evidence:
  `anthropic.test.ts` "sends the key as x-api-key beside the pinned version header, never as
  a bearer token" asserts the header set; `check:guardrails` denies `x-app: cli`,
  Claude Code user agents, both Claude Code identifier spellings, and (new in this
  review) the `claude-code-<date>` beta header, the `oauth-<date>` beta header, and a
  bearer token built from an Anthropic key.
- [x] **Key handling is never logged.** The key lives in one private field and is read only
  when the request headers are built. It is never interpolated into an error: HTTP failures
  carry the server body and status (`transport.ts`), stream failures carry the server's
  error type and message. Evidence: `anthropic.test.ts` "never lets the key into an HTTP
  failure" asserts the key is absent from `String(error)`, `JSON.stringify(error)` and the
  stack after a 401 whose body names `x-api-key`; `diagnostics.test.ts` "scrubs
  anthropic-shaped keys wherever they appear" proves the diagnostics redactor catches the
  `sk-ant-` shape; the memory redactor's `sk-` shape rule already covered persistence.
- [x] **Credential precedence is the deliberate-source rule, unchanged.** `KEYWORK_ANTHROPIC_API_KEY`
  outranks the saved key, which outranks ambient `ANTHROPIC_API_KEY`, and an empty value
  counts as absent. Evidence: `runtime.test.ts` "registers anthropic from an API key only".
- [x] **`/connect` verifies with the same headers the provider sends.** The targets screen
  gains `Anthropic` as an API-key target; verification hits `GET /v1/models` with `x-api-key`
  and `anthropic-version` and no bearer header. Evidence: `connections.test.ts` "verifies the
  anthropic target with x-api-key and the version header, never a bearer token".
- [x] **User docs state the API-key-only policy.** `README.md` (environment table and the
  attribution paragraph), `docs/vision.md`, `docs/backlog/README.md`, `AGENTS.md`, and
  [`../live-smoke/anthropic.md`](../live-smoke/anthropic.md) all say it in the present tense.
- [x] **No influencer code.** `messages-wire.ts` and `anthropic.ts` were written from the
  public Messages API documentation (streaming, thinking, prompt caching, versioning pages,
  read 2026-09-03). `NOTICE` is untouched because nothing was adapted.
- [x] **CI guard strengthened, nothing weakened.** `scripts/guardrail-patterns.json` gains
  `claude-code-beta-header`, `oauth-beta-header`, and `bearer-anthropic-key`, each with a
  `flagged` sample that `scripts/checks.test.ts` proves is caught, plus one `allowed` sample
  (`x-api-key` beside `anthropic-version`) that proves the legitimate header pair passes.
  Existing patterns are byte-identical. `bun run check:guardrails` is green on the tree.

## Re-run 2026-09-06 (G4 visible thinking)

Diff scope: `packages/engine/src/providers/anthropic.ts` (a `thinking_delta` now also yields a
display-only `visible-thinking` delta), `packages/engine/src/providers/messages-wire.ts` (a
`thinking` request field added only when the request opts in), `messages.ts` / `provider.ts`
(the new part and delta), plus session, schema, and TUI files that never touch the wire.

- [x] **Zero OAuth code paths.** The G1 scan above, re-run over `anthropic.ts` and
  `messages-wire.ts`, still returns nothing.
- [x] **Zero subscription endpoints or client-ID spoofing.** `rg "anthropic\.com|claude\.ai|claude\.com" packages/`
  still lists only `api.anthropic.com/v1` and the console key page in `builtins.ts`.
- [x] **No headers imitating Claude Code.** The header set is untouched; the only request change is
  a body field (`thinking`), asserted absent by default in `anthropic.test.ts` "asks for
  thinking only when the request opts in and leaves the default body byte-identical". No
  `anthropic-beta` header was added (the `display: "updates"` beta was deliberately not used).
- [x] **Key handling is never logged.** No new code path reads the key; the 401 test still passes.
- [x] **Credential precedence, `/connect`, user docs, influencer code.** Unchanged by this diff;
  `NOTICE` untouched.
- [x] **CI guard.** `scripts/guardrail-patterns.json` untouched; the pattern self-tests in
  `scripts/checks.test.ts` pass. `bun run check:guardrails` reports no violations (run with
  `BUN_JSC_useRegExpJIT=false` on the reviewing machine, whose Bun 1.3.9 crashes in the
  regex JIT mid-scan; the repo pins Bun 1.3.14).

## Re-run 2026-10-02 (117 SW2 to SW6: the 5.5 generation, effort, tool search, progress, cache reasons)

Diff scope: `packages/engine/src/providers/anthropic.ts` (an `anthropic-beta` header computed from
the model, a 128k default `max_tokens` for the wide-output models, progress-update blocks, the
response id and `diagnostics` read off `message_start`), `packages/engine/src/providers/messages-wire.ts`
(`output_config.effort`, effort-only and `tool_addition` system messages in place, `thinking.display:
"updates"` while thinking is hidden, `diagnostics.previous_message_id`), the new
`packages/engine/src/providers/claude-models.ts` (one generation table for every feature cut),
plus `provider.ts`, `agent.ts`, `request-marks.ts`, pricing, session, and TUI files that never
touch the wire.

- [x] **Zero OAuth code paths.** The G1 scan, re-run over `anthropic.ts`, `messages-wire.ts`, and
  `claude-models.ts`, returns nothing.
- [x] **Zero subscription endpoints or client-ID spoofing.** No host or path changed; the only
  appended path is still `/messages`.
- [x] **No headers imitating Claude Code.** Reworded per decision 117-1: the provider sends
  `content-type`, `accept`, `anthropic-version: 2023-06-01`, `x-api-key`, registration
  decorations, and, on models that take them, one `anthropic-beta` header naming public Messages
  API feature betas and nothing else. No `user-agent`, no `x-app`. The header is a function of
  the model id only (the set never changes inside a conversation, so it never costs a cache
  miss), and the full list of betas keywork sends is:
  - `inline-tools-2026-09-15` (tool definitions inside `tool_addition` blocks): Claude Opus 4.8
    and later Opus, Sonnet 5.5, Fable 5.1, Mythos 5.1.
  - `mid-conversation-output-config-2026-07-01` (per-message effort): Opus 5 and later Opus,
    Sonnet 5.5, Fable 5.1, Mythos 5.1.
  - `thinking-display-updates-2026-08-18` (progress updates while thinking is hidden): Opus 5.5,
    Sonnet 5.5, Fable 5 and later, Mythos 5.1.
  `compact-2026-09-04` is allowed by 117-1 and not sent: nothing in this diff uses it. Haiku 4.5,
  Sonnet 4.6 and earlier, Sonnet 5, and unrecognised ids get no beta header at all. Evidence:
  `anthropic.test.ts` "sends the public feature betas as one stable header and opens the 128k
  ceiling" (exact header string, no `authorization`), "sends no beta header to a model that needs
  none"; `claude-models.test.ts` "names only the public feature betas decision 117-1 allows".
  `check:guardrails` still denies the `claude-code-<date>` and `oauth-<date>` betas; the patterns
  are byte-identical.
- [x] **Key handling is never logged.** No new code path reads the key; the 401 test still passes.
- [x] **No forced `tool_choice`, no `budget_tokens` on the 5.5 generation.** keywork never sends
  `tool_choice`; thinking on a model with adaptive thinking is `{type: "adaptive"}` only.
  Evidence: `messages-wire.test.ts` "never sends a forced tool_choice or a thinking budget to a
  5.5-generation id" (Opus 5.5, Sonnet 5.5, Fable 5.1, Mythos 5.1, thinking on and off, effort
  set and changed).
- [x] **Credential precedence, `/connect`, user docs, influencer code.** Unchanged; `NOTICE`
  untouched. Everything was written from the public effort, thinking, mid-conversation system
  messages, cache diagnostics, pricing, models, and deprecations pages (read 2026-10-02).
- [x] **CI guard.** `scripts/guardrail-patterns.json` untouched; `bun run check:guardrails` green.
- [ ] **Live smoke on a post-2026-08-31 key.** Not run (no key in the lane). The tool-search
  turn on Opus 5.5 in [`../live-smoke/anthropic.md`](../live-smoke/anthropic.md) step 6 is what
  proves or disproves the prefix-binding 400; the mock tests prove the wire shape only.

## Re-run 2026-10-07 (117 context economy: thinking replay per generation)

Diff scope: `packages/engine/src/providers/messages-wire.ts` (prior-turn owned thinking blocks
are replayed on models that preserve them, current-turn-only elsewhere; `thinkingReplayFor`),
`packages/engine/src/providers/claude-models.ts` (one `preserved-thinking` row in the generation
table), `packages/engine/src/session/entries.ts` (the keep-tail projection strips thinking bound
to the pre-compaction prefix), plus agent, session, TUI, and CLI files for mid-run compaction and
`/forget` that never touch the wire. `anthropic.ts` is untouched.

- [x] **Zero OAuth code paths.** The G1 scan, re-run over `anthropic.ts`, `messages-wire.ts`,
  and `claude-models.ts`, returns nothing.
- [x] **Zero subscription endpoints or client-ID spoofing.** No host, path, or header changed.
- [x] **No headers imitating Claude Code.** The header set is byte-identical; the beta list from
  the 2026-10-02 review is unchanged (no `thinking-binding-controls-*` beta was added: the lane
  strips stale blocks itself instead of asking the API to drop them, and decision 117-1 does not
  list that beta). The only request change is which assistant `thinking` blocks ride in
  `messages`, and only blocks the same provider and model produced are ever sent (IR-13 kept).
- [x] **Key handling is never logged.** No new code path reads the key; the 401 test still passes.
- [x] **No forced `tool_choice`, no `budget_tokens` on the 5.5 generation.** Unchanged;
  `messages-wire.test.ts` "never sends a forced tool_choice or a thinking budget" still passes.
- [x] **Credential precedence, `/connect`, user docs, influencer code.** Unchanged; `NOTICE`
  untouched. The replay rule was written from the public prompt-caching page ("thinking blocks
  and the messages cache") and the Claude Fable 5.1 migration notes on preserved thinking and
  keep-tail compaction (read 2026-10-07).
- [x] **CI guard.** `scripts/guardrail-patterns.json` untouched; `check:guardrails` green.
- [ ] **Live smoke on a post-2026-08-31 key.** Still not run. The prefix-binding check is what
  proves the stripped keep-tail is accepted after a compaction; the mock tests prove the wire
  shape only.

## Re-run 2026-11-10 (123 campaign request admission)

Diff scope: `packages/engine/src/providers/anthropic.ts` imports and calls
`assertRequestControls` before constructing a request. Unsupported bounded campaign calls
fail before credential or network work. The Anthropic wire, endpoint, headers, key handling,
and model feature mapping are unchanged.

- [x] **Zero OAuth code paths.** The G1 scan over `anthropic.ts`, `messages-wire.ts`, and
  `claude-models.ts` returns no matches.
- [x] **Zero subscription endpoints or client-ID spoofing.** The diff adds only the request
  admission call; authentication remains the public Messages API key path.
- [x] **No headers imitating Claude Code.** Header construction and feature betas are unchanged.
- [x] **Key handling is never logged.** No new code reads credentials; the existing HTTP failure
  redaction regression passes.
- [x] **Credential precedence, `/connect`, user docs, influencer code.** Unchanged; `NOTICE`
  untouched. The admission check is original implementation work.
- [x] **Focused validation.** `anthropic.test.ts` and `bounded-requests.test.ts` pass, including
  rejection of unsupported bounded calls before network access. `bun run check:guardrails`
  reports no violations; guardrail patterns are unchanged.
- [ ] **Live smoke.** Not run; this change makes no paid requests and adds no Anthropic wire behavior.

## Re-run 2026-12-17 (cut replies counted, reply timing, silence limits)

Diff scope: `packages/engine/src/providers/anthropic.ts` passes the usage it reads at
`message_start` and `message_delta` to the request's optional `onUsage` as it arrives, and times
the reply from its first content block through the engine's own `ReplyWatch`;
`packages/engine/src/inference/adapters.ts` gives every transport without a local adapter,
Anthropic included, a fetch that ends a reply after three minutes with no bytes or five minutes
of silence (`watchedFetch`). The request body, endpoint, headers and key handling are unchanged.

- [x] **Zero OAuth code paths.** The G1 scan over `anthropic.ts`, `messages-wire.ts`, and
  `claude-models.ts` returns no matches.
- [x] **Zero subscription endpoints or client-ID spoofing.** No host, path or credential changed;
  the watched fetch passes the provider's URL and init through and adds only an abort signal.
- [x] **No headers imitating Claude Code.** Header construction and feature betas are unchanged;
  the diff touches no line that builds a header.
- [x] **Key handling is never logged.** No new code reads credentials; the timeout sentence names
  the connection and the model only, and the 401 redaction test still passes.
- [x] **Credential precedence, `/connect`, user docs, influencer code.** Unchanged; `NOTICE`
  untouched. The work is original.
- [x] **Focused validation.** `anthropic.test.ts`, `adapters.test.ts` and `health.test.ts` pass,
  including usage reported before a `max_tokens` cut and a reply that never answers ending in the
  engine's sentence after three attempts. `bun run check:guardrails` reports no violations;
  guardrail patterns are unchanged.
- [ ] **Live smoke.** Not run; this change adds no Anthropic wire behavior.

## Re-run 2026-12-17 (keys saved without a terminal: `POST /models/connections`, `PUT /models/starting`, `GET /models`)

Diff scope: `packages/server/src/routes/models.ts` adds `POST /models/connections` (contract 1.46),
which takes an optional provider key, Anthropic's included, over the authenticated local API, and
`PUT /models/starting`; `packages/cli/src/serve-connect.ts` serves both through the same
`connectionsPort` (`packages/cli/src/inference/connections.ts`) that `keywork connect` uses: the
same draft checks, the same verification request, the same `persistDraft` into the credential
store. `GET /models` and `POST /models/probe` change only for local servers and listed facts
(modalities, the server recognition memory, the tool probe for models that can hold a
conversation). This part changes nothing in `anthropic.ts`, `messages-wire.ts`, `claude-models.ts`,
`adapters.ts` or the guardrail patterns. It corrects the scope of the entry above, which covered
the provider diff alone: "no new code reads credentials" held for that diff, not for the change set
it belongs to.

- [x] **Zero OAuth code paths.** The G1 scan over `serve-connect.ts`, `routes/models.ts`,
  `anthropic.ts`, `messages-wire.ts` and `claude-models.ts` returns no matches. The route offers
  only the API-key built-ins (`builtInTargets` skips every provider whose auth is not `api-key`),
  takes only `key`, and saves it as `{ type: "api_key" }`; it accepts no token, starts no sign-in
  and listens for no callback, and `target: "chatgpt"` is refused as no provider it connects.
- [x] **Zero subscription endpoints or client-ID spoofing.** Anthropic's address is fixed for the
  route as for `keywork connect` (`endpointEditable: false`); a request that sends an `endpoint` for
  a built-in is refused (`refused: target`, `field: endpoint`). The host scan still lists only
  `api.anthropic.com/v1` and `platform.claude.com/settings/keys` outside tests.
- [x] **No headers imitating Claude Code.** The route builds no header; verification goes through
  the unchanged `authHeaders`. Evidence: `serve-connect.test.ts` "connects Anthropic by its API key
  alone, sent as x-api-key and never as a bearer token" asserts every request went to
  `https://api.anthropic.com/v1/` with `x-api-key` and `anthropic-version: 2023-06-01` and no
  `authorization` header. `connections.test.ts`'s anthropic verification test still passes.
- [x] **Key handling is never logged.** A key sent to the route lives in the draft, goes into the
  verification headers, and is stored by `saveCredential` under the connection's name (the system
  credential store unless `secretStore: plaintext`); `keywork.json` gets at most a custom
  connection's address and credential source, and nothing for a built-in, never the key. A verification failure is scrubbed by `withoutKey` before
  `rememberFailure` writes it, and again by `keptOutOf` before the route answers; a thrown error is
  rethrown with the key replaced, so the server's fault notice (which prints the stack) and its
  `500` never hold it. The server logs no request body. Evidence: `serve-connect.test.ts` asserts
  the key is absent from the answer on success (custom and Anthropic), and that a server echoing
  the key in a 401 body yields `Bearer …` in the refusal and nothing saved. The thrown-error path
  is checked by reading, not by a test.
- [x] **Credential precedence.** Unchanged: the route writes the same saved-key slot
  `keywork connect` writes, so `KEYWORK_ANTHROPIC_API_KEY` still outranks it and ambient
  `ANTHROPIC_API_KEY` still ranks below it (`runtime.test.ts` "registers anthropic from an API key
  only" passes). With no `key`, the route uses the saved key or the environment as `/connect` does.
- [x] **`/connect` verifies with the same headers the provider sends.** The route calls the same
  `connectionsPort.verify`; see the header evidence above.
- [x] **`GET /models` reads no Anthropic key and makes no Anthropic request.** Its market rows
  still come from the registry's state; the new probing work (`probe.ts`, `cache.ts`,
  `eligibility.ts`) reaches only local model servers.
- [x] **User docs, influencer code.** The route's OpenAPI summary and `docs/events.md` say where a
  key is kept and that it never appears in an answer, error, event or log; the API-key-only policy
  text is unchanged. The work is original; `NOTICE` untouched.
- [x] **Focused validation.** `serve-connect.test.ts`, `routes/models.test.ts`,
  `inference/connections.test.ts`, `inference/runtime.test.ts` and `setup.test.ts` pass.
  `bun run check:guardrails` reports no violations; guardrail patterns are unchanged.
- [ ] **Live smoke.** Not run; the route's only Anthropic request is the existing `GET /v1/models`
  check, and it makes no paid request.

## Re-run 2026-12-23 (pictures kept as files beside the log, contract 1.48)

Diff scope: `packages/engine/src/providers/messages-wire.ts` maps an image part to an image block
only when the part carries its bytes; a part that is a bare reference to a kept file
(`{ type: "image", mediaType, bytes, id }`) is mapped to nothing, through `loadedImages` in
`packages/engine/src/providers/wire-parts.ts`. What asks a model (`Agent`) loads each kept picture
from its file before the request is built, so the request body for a loaded picture is what it
was. Endpoint, headers and key handling are untouched.

- [x] **Zero OAuth code paths.** The G1 scan over `anthropic.ts`, `messages-wire.ts` and
  `wire-parts.ts` returns no matches.
- [x] **Zero subscription endpoints or client-ID spoofing.** No host, path or credential changed.
- [x] **No headers imitating Claude Code.** The diff touches no line that builds a header.
- [x] **Key handling is never logged.** No new code reads credentials.
- [x] **Credential precedence, `/connect`, user docs, influencer code.** Unchanged; `NOTICE`
  untouched. The work is original.
- [x] **Focused validation.** `messages-wire.test.ts` ("carries images as base64 source blocks"),
  `anthropic.test.ts` and `agent.test.ts` pass, the last with a kept picture loaded for the request
  and a note in place of one whose file is gone. `bun run check:guardrails` reports no violations;
  guardrail patterns are unchanged.
- [ ] **Live smoke.** Not run; a loaded picture is sent as before.

## Deviation of record

The overlay named the official `@anthropic-ai/sdk`. The landed provider uses keywork's own
transport (`postForStream`, `sseJsonEvents`, `RetryingProvider`) instead, for one retry story,
one redaction story, one `fetchFn` seam for fixtures, and no new dependency to pin. The SDK
remains an option; nothing in the guardrail depends on which one is used. Details in
[`../backlog/70-anthropic.md`](../backlog/70-anthropic.md).

## Sign-off

Reviewer of record: Jordan Moak.

- [ ] Reviewed and signed: ______________________ (date)
