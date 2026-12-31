# What a local tool check proves

**004 · 2026-12-31 · Proposed**

A local server can answer HTTP 200 with a cancelled sentence or half of a tool call. The old check took the sentence as evidence that the model could only chat and the partial call as proof that it could use tools. Both verdicts survived a restart. The [model inventory](../events.md#what-the-contract-promises) now keeps a verdict only when the check has an answer.

The check offers one zero-argument function, `keywork_probe_ping`, in a non-streaming chat request. A successful reply puts complete calls to that function in `message.tool_calls`. Every call must pass. The server can omit the empty arguments or send an empty string. When it supplies JSON, it must decode to an object. The check never runs a tool.

A reply may finish with `tool_calls`, `function_call` or `stop`. Some local servers omit the finish reason on a complete non-streaming reply. A completed reply in words alone still establishes conversation-only support, as does a server refusing the tools field. A server reporting a call must include it in `tool_calls`.

An explicit `null` or unrecognized finish reason, an output limit, a server error, or an incomplete or unrelated call leaves the check undecided. Without earlier evidence the model can chat while it waits. The next ordinary request that needs the check can ask again after one minute. An interrupted recheck preserves a previous verdict for the same server fingerprint and model.

An explicit check with both `refresh` and `behaviour` returns the tool evidence from this attempt. A refused request, for example HTTP 403, can leave this answer undecided even though the normal inventory still remembers an earlier successful ping. This lets a client describe the current check without presenting cached evidence as a new reply.

There is no cache migration. To replace a verdict learned by an older version, send the selected `endpoint` and `model` to `POST /models/probe` with `behaviour` and `refresh` both true, then read `GET /models` again. The [probe tests](../../packages/engine/src/models/capabilities/probe.test.ts) cover recovery and what survives a restart.
