# Outside program test fixtures

**006 · 2027-01-01 · Proposed**

The outside-agent tests start many short-lived processes. Loading the same TypeScript
program in every child made startup a substantial part of these tests, even for a process
that immediately closed its input.

The test installer uses the repository’s Bun toolchain to prepare each fixture as Node
JavaScript when its test module first needs it. Bun callers can use their own executable even
with a restricted search path. If a Node caller has no Bun executable, the entry
imports the original TypeScript file. A failed build still fails the test.

Only the program text is reused. Each install writes its own entry point and script
into its temporary directory. The children still go through executable discovery,
process startup, pipes and shutdown. Sessions, turns, permission decisions, recordings
and process IDs remain local to each installation.

Keep the two fixture entry points self-contained. They can use Node built-ins and type
imports. A runtime import relative to the original source would resolve from the
temporary directory instead. Run the outside tests in a fresh worker after editing a
fixture. No generated copy belongs in the source tree.

For a timing comparison, alternate the two revisions on the same machine and check
the case names and outcomes before comparing elapsed time. Keep timing thresholds
out of the tests. The installed clients and live runs are unaffected.

```sh
bun run test --maxWorkers=2 packages/cli/src/serve-outside.test.ts packages/engine/src/outside/
```
