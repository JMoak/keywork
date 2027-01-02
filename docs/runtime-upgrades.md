# Shared-engine upgrades

Keywork and Stead use one shared engine. Contract-aware apps can ship and run independently:
their bundled engine versions may differ while their exact wire contract matches. Each
consumer and client explicitly opts in with `--contract <contract>`, which must match its
bundled bootstrap. The registry retains the bundled version as provenance and records
`compatibility: "contract"` as its admission requirement. A missing compatibility field
continues to mean an exact-version legacy requirement.

The engine artifact itself remains exact and immutable. Its version, contract and SHA-256
identify the executable selected for this account. Different binary contents under the
same version and contract are refused. A distinct build needs a new published version.
An older compatible bundle reuses the selected newer engine; it never downgrades it.

## Compatible app updates and deferred engine activation

`keywork node status --json` advertises `runtimeCompatibility: 1` when the invoked bootstrap
supports this lifecycle. Apps must require that capability before using `--contract`.
An old binary cannot be made contract-aware by changing an installed consumer record.
Update each app to a capability-aware bootstrap and let it register normally; remaining
legacy registrations continue to protect clients that still use exact-version admission.
This is a one-time adoption boundary, not a requirement for matching future app versions.

Normal consumer installation verifies the candidate and the selected artifact, then reuses
a running compatible engine. It does not stop or restart a live service, even when a
snapshot looks idle: a routine or event could begin work immediately afterward. Successful
installation returns the actual selected `runtime`; a newer candidate may also return
`deferred: { version, reason }`. Reasons distinguish a running runtime, active client leases,
legacy or incompatible consumers, and protected work. The app remains usable on the selected
compatible engine. There is no second engine and no background activation queue.

`deferred` is answered only for a strictly newer engine with the same contract. That engine is
verified and stored by then, and it waits: installing again never makes a running engine give
way. `keywork node upgrade` with the same product, installation and contract brings it forward
in one step the keeper agrees to, as described under
[Bringing a newer engine forward](#bringing-a-newer-engine-forward). An installation that
answers without `deferred` left nothing waiting.

The reason is the first thing that kept the installation from replacing the engine. They are
looked for in this order, so an earlier one can hide a later one:

| `deferred.reason` | What was found | What `node upgrade` does about it |
|---|---|---|
| `consumer-conflict` | Another product is registered for exactly the old version. | Lets go of it and names it in `left`. |
| `active-clients` | A window holds a lease on the engine. | Refuses with `active-clients` until it is closed. |
| `runtime-running` | The engine is running. | Stops it and starts the newer one. |
| `active-work` | A console from before client leases holds a folder. | Refuses with `active-clients` until it is closed. |

`node upgrade --check` names every product with a window open, whichever reason was given, so
it is the answer to go by. It does not say which products would be let go.

A newer same-contract engine can also be activated by hand, which makes no copy of the saved
state and has no way back. Finish work and close attached apps. Allow up to 30 seconds for
disconnected client leases to expire, then explicitly stop the runtime:

```sh
keywork node stop --json
```

Stopping is an intentional interruption, not a drain operation; finish tasks and permission
requests first. It verifies that the supervisor and recorded children have stopped while
preserving product registrations, served-workspace configuration, home, and history. Launch
the updated app, or retry its normal `node consumer install ... --contract <contract>` command.
The stopped activation takes the mutation and supervisor ownership locks and checks the
processes again before selecting the newer artifact. Configured homes and idle creatures
do not require deregistration at this stopped point: they resume under the newer engine.
If a client or service restarts first, activation stays deferred or refuses the race.

Service registration is applied while stopped, with durable activation intent in the runtime
registry. Selection is committed before starting the new executable. A failed or interrupted
handoff blocks client admission until consumer installation repairs it forward. Retry the
same operation; do not delete the registry or restore an older executable after a candidate
may have opened state. Startup verifies the selected executable's checksum and running
version/contract. The updated legacy `node install` command refuses to replace a managed
selection; `node run` permits only its selected, verified artifact. These guarantees apply
to the managed lifecycle, not arbitrary older executables that predate these checks.

Capability 1 also commits to compatible shared lifecycle records and configuration formats.
Wire-contract equality alone is not permission to change storage incompatibly: older
bootstraps still perform lifecycle mutations. A future breaking lifecycle format needs a
new capability or delegation to the selected engine, with an explicit migration policy.

## Bringing a newer engine forward

An app whose bundled engine is strictly newer than the selected one brings the shared engine
forward itself, in one step the keeper agrees to. The step is the same whether the newer engine
speaks another contract or the same one. An engine of the same version never takes over, and
neither does an older one. The app asks first what the step would mean, which changes nothing:

```sh
keywork node upgrade --check --product stead --installation "STEAD_INSTALLATION_ID" --contract <contract> --json
```

`not-needed` means there is nothing to bring forward, and the ordinary consumer installation is
the next step. `needed` names both engines (`from`, `to`), the products with a window `open` on
the old one, the folders where a conversation is `working` this moment, and how many folders
the engine `serves`. When `from` and `to` name the same contract, the products that speak that
contract stay registered. The app says this in its own words and asks once. The same command
without `--check` then does it:

1. It refuses with `active-clients` while a window is open, and changes nothing. A window on
   the same contract may hold a lease of its own on the old engine; it lets go of it first with
   `keywork node client detach`.
2. It checks that the disk has room, then verifies and stores the new engine. Nothing has
   stopped yet.
3. It stops the old engine and every process it recorded. Work under way ends as it does at
   any stop, and a question that waits keeps waiting.
4. It copies the saved state to `.keywork/backups/before-<version>`, without the engines, the
   logs and earlier copies. It does so for the same contract too: a newer engine may write what
   the older one never wrote, and going back needs what was there before.
5. It lets go of the products the new engine cannot serve, which it names in `left`: those on
   another contract, and those registered for exactly the old version. Each registers again
   once it is updated. Served folders stay on the list.
6. It registers and starts the new engine, and waits up to 90 seconds until every folder the old
   engine answered for answers again.

If step 6 fails, the new state is moved aside inside that backup, the copy is put back, the old
registrations return and the old engine starts again. The command then answers `went-back`
with the reason. If the old engine does not start either, the message says where the whole copy
is. Backups are never deleted by the engine.

An interrupted upgrade is finished by running the same command again. The engine is never
taken backwards this way. The manual procedure below remains for an old CLI that has no
`node upgrade`, and for removing a product by hand.

## Before maintenance by hand

Obtain installers supporting the target contract and keep a working `keywork` CLI available outside the
app directories you may uninstall. Use a CLI that supports `node consumer` and
`node workspace`. Keep the previous matching installers available until validation ends.

Finish current tasks, including any waiting for your approval. Decide explicitly to
interrupt background chores for the maintenance window. Quit both apps completely,
including tray instances, and close attached CLI sessions. Wait at least 30 seconds for
crashed or disconnected client leases to expire. Do not relaunch an old app during these
steps: startup would register its old requirement again.

Record the served workspaces before changing anything:

```sh
keywork node workspace list --json
keywork node status --json
```

Save each workspace's `cwd`, optional `slug`, and `home` flag. Also retain the existing
`.keywork` state and your project folders. This procedure does not delete the private
home, creatures, session journals, project bindings, memory, permissions, or history.

## Stop serving the recorded workspaces

Finishing tasks alone is insufficient: a workspace containing a creature keeps the
runtime available, and an offline configured workspace is conservatively retained.
Explicitly remove every recorded workspace from the node's served list:

```sh
keywork node workspace remove "/absolute/path/from/cwd"
keywork node workspace remove "/absolute/project/path" --workspace "recorded-slug"
```

Use the second form only when that row has a non-null slug. Include the private home row,
whose folder is `<user profile>/.keywork/home`; it has no workspace slug. On Windows, the
home command in PowerShell is:

```powershell
keywork node workspace remove "$env:USERPROFILE/.keywork/home"
```

These commands stop serving a workspace and preserve its files. They are an explicit
request to interrupt its background activity. Run `keywork node workspace list --json`
again and confirm that `workspaces` is empty. If the node is running, also wait until
`keywork node status --json` reports no workspace children. Do not proceed while another
client is reopening a workspace.

`keywork node uninstall` alone is insufficient: it preserves the served-workspace
configuration, so the replacement engine would still refuse the upgrade.

## Remove the old product registrations

A full Windows app uninstall invokes its product-scoped removal hook. An in-place app
update skips that hook. Alternatively, remove each registration explicitly before
installing the new pair. Each app stores its installation ID as plain text in
`runtime-consumer.id` inside its own user-data directory. Pass that file's trimmed value
as `--installation`, without adding the product prefix:

```sh
keywork node consumer remove --product keywork --installation "KEYWORK_INSTALLATION_ID" --json
keywork node consumer remove --product stead --installation "STEAD_INSTALLATION_ID" --json
```

For the standard Windows user-data locations, PowerShell can read those values directly:

```powershell
$keyworkInstallation = (Get-Content -LiteralPath "$env:APPDATA/keywork/runtime-consumer.id" -Raw).Trim()
$steadInstallation = (Get-Content -LiteralPath "$env:APPDATA/stead/runtime-consumer.id" -Raw).Trim()
keywork node consumer remove --product keywork --installation $keyworkInstallation --json
keywork node consumer remove --product stead --installation $steadInstallation --json
```

Only remove products actually installed for this account. Multiple installations require
their own IDs. On macOS and Linux, use each app's actual user-data directory and the same
CLI commands; this candidate's automated uninstall hook is Windows-specific.

The first removal normally reports `retained` because another consumer remains. The final
idle removal reports `removed`. `absent` means that exact product/ID was not registered;
check the ID rather than deleting runtime files. If the result remains `retained`, its
`reasons` identify consumers, clients, or work still holding the runtime. Resolve those
requirements before continuing. Ordinary app uninstall deliberately keeps authorized
work running.

Never delete `runtime.sqlite`, the managed engine directory, or `.keywork` to bypass an
admission refusal. Those files are not a substitute for the maintenance steps.

## Install compatible products and restore service

Install products supporting the target contract. Launch the first and enable background work; with the old
requirements removed and no served workspaces, it can register the new engine. Launch
the second; a contract-aware release accepts the selected engine's contract even when its
own bundle has a different version. Legacy products still require an exact matching engine.

Open the creature home through either app, then reopen the recorded projects through the
apps or the workspace controls. The private home must be opened as the managed home,
not added as an ordinary project. Reopening restores serving over the existing files.
Confirm the expected creatures, memory, history, and project bindings before resuming
chores. Review interrupted work before resubmitting it; the upgrade does not replay a
partially completed task on your behalf.

## State written for work through the keeper's own agent program

A conversation using `codex/<model>` or `claude/<model>` runs through the program the keeper
installed and signed in to. That adds three things to saved state, all decided on 2026-12-22:

- One session entry, `keywork.outside-session`, with the program's name, its own name for
  the conversation, the folder and the time. It is never sent to a model and never shown.
- One session entry, `keywork.outside-mode`, for each time the keeper chooses a mode, with the
  program's name and the mode's own name in that program. The last one counts, also after an undo,
  until the conversation moves to another program. It is never written to `keywork.json`.
- The reference itself, in `model_change` entries, in a creature's file, and in `keywork.json`
  when the keeper picks it as the starting model. The engine never writes it there on its own.

**Which Codex modes appear.** During discovery, Keywork reads the keeper's settings
and asks Codex which approval policies and sandboxes it permits. The app-server request
`configRequirements/read` takes no arguments. Keywork sends `null` for its parameters
so a strict reader can return those limits. If the program does not support that
request, the choices remain suggestions. Codex enforces its own requirements.

**An older engine over newer state.** It keeps both entries without reading them, though a session
tree may list them as entries of an unknown kind. It knows no provider named `codex`: a
creature's conversation says so when it is asked to work, any other conversation falls back
to the starting model, and an unusable starting model is reported as one that needs choosing.
Nothing is lost, and choosing another model puts it right.

**A newer engine over older state.** There is nothing to migrate. No old entry changes meaning.

**Handoffs (2027-01-02).** A new program receives a short text summary on the next send.
It includes the newest lines that fit in 8,000 characters, with up to 800 characters of
content per line. The engine matches calls to results in the tool messages immediately
following them. It distinguishes reported success from a nonzero command exit, an error
or refusal, and a missing or ambiguous result. A large batch has an outcome count
and whole problem reports where space allows. A plain filename or a short build or
test command can appear. Tool output, other arguments and image bytes stay out of
the tool reports.

The retelling follows the active branch and its edits. It leaves out verbatim skill
appendices and memory exchanges recognized by session replay, including older
recordings. A generated summary has its own label. It may still mention earlier work,
even after the original words were removed. Treat conversation text and filenames as
potentially sensitive. Check the workspace before retrying, especially after a stop.
The session format, permissions and protocol stay the same.

**Recovery.** A missing program or sign-in needs the keeper's attention. When the program
is available but has lost its conversation, the engine starts a new one with the same kind
of summary. After an undo, a rewritten or forgotten message, a compaction, a fork,
or a switch to another program, the older conversation is
never resumed, because it heard something this one no longer says. Deleting its entry has the
same effect. A mode the program no longer offers fails the turn in a sentence that names it, until
another is chosen. The program's own files are never opened, changed or removed.

**Checking an upgrade.** A plan-covered turn can start a background refresh of the
program's account and model list. That refresh can outlive the turn. In
`serve-outside.test.ts`, wait for the agent report before counting requests. With
that baseline, compacting or flushing the conversation must add zero requests.
