# The stead workshop kit for Docker Sandboxes (`sbx`)

A creature's workshop is one `sbx` microVM grown from this kit. The node drives it through
`packages/engine/src/workshop/sbx.ts`; nothing here is run by hand in normal use.

| File | What it is |
|---|---|
| `spec.yaml` | The kit, schema version 2, in JSON syntax (a YAML subset), so tests read it with `JSON.parse`. |
| `everyday.json` | The everyday set: the hosts every sealed workshop may read from, one line per host saying what it is for. The engine's own list, the same on every machine. |
| `again/spec.yaml` | The kit a workshop is made again from: its image is the workshop's own disk, saved as a local template (`stead-<id>:<n>`); it runs no setup and names no host. |

## What the kit gives a workshop

- **The VM.** A digest-pinned `docker/sandbox-templates` shell image (Ubuntu 26.04) passed as
  `--kit-arg image=...`. The qualified digest lives beside the pinned `sbx` version in
  `qualifiedTemplate` and `qualifiedSbxVersion` (`packages/engine/src/workshop/sbx.ts`). The node
  creates with `--pull missing`: a digest never changes, so the registry is asked only once.
- **Sizes at creation.** `--cpus` and `--memory` come from the workshop spec; the root disk comes from
  `DOCKER_SANDBOXES_ROOT_SIZE` in the environment of `sbx create` (RUN-008).
- **No credentials.** The kit declares none. For each model-provider credential the creature is
  granted, the node picks a placeholder, bakes it into the VM with `create -e NAME=<placeholder>`, then
  hands the real value to `sbx secret set-custom --sandbox <name> --placeholder <placeholder>
  --value-stdin`. The value travels on stdin to the host proxy and never sits in an argument, a file
  in the VM, or the VM's environment; the proxy swaps it into request headers on the way out to the
  named host only (RUN-003). `set-custom` alone does not put the placeholder in the VM's environment.
- **Setup network.** `permissions.network.allow` names the Ubuntu mirrors the setup step needs to
  install Xvfb and ImageMagick, each on port 80 and 443 only. The setup first drops the template's
  Docker apt source, so nothing but those mirrors is asked. Kit allow rules stay allowed at runtime
  for every method; the mirrors are in the everyday set, so right after creation the node denies every
  sending method to them instead of the mirrors themselves.
- **npm's audit is off** (`NPM_CONFIG_AUDIT=false`): `npm install` would otherwise POST the dependency
  list to the registry after every install, a send the workshop refuses, which would ask the keeper a
  question on the first install. `npm audit` run by hand still asks.
- **The display.** `stead-display snapshot` starts Xvfb on `:99` at 1280x800 with `-nolisten tcp` and
  prints one PNG of the screen, scaled to at most 1024x768 (1024x640 here, RUN-023), as base64. It
  exits 3 when Xvfb or ImageMagick is absent, which the node reads as "no display".

## Egress from deny-all, with an everyday set to read from

A sealed workshop reaches only what its rules name; everything else is refused. Its rules come from
four places, and `planSbxEgress` in `packages/engine/src/workshop/egress.ts` turns them into sbx rules:

1. **The everyday set** (`everyday.json`): package registries, a code host and the Ubuntu mirrors.
   Each may be read from: `GET`, `HEAD` and `OPTIONS`, plus the one `POST` a git clone or fetch makes
   (`/**/git-upload-pack`). Nothing may be sent to them, so a token left in a shared folder (an
   `.npmrc`, an `.env`) cannot publish a package or push as the keeper: the first request of a push
   (`GET /**/info/refs?service=git-receive-pack`) is refused, so the token never leaves.
2. **The creature's own rules** (`egress` in its workshop spec) and its brokers' hosts, as before.
3. **The keeper's answers** (see below): a host he let it read from is like an everyday host; a host
   he let it send to takes every method.
4. **What the machine already allows** (the global policy and the kit's own allows), which the engine
   cannot change, only narrow per sandbox.

The two kinds of machine:

- **Deny-all** (`sbx policy init deny-all`, or a machine where the engine chose it): nothing is
  inherited, so the set is written as sandbox allow rules (`GET,HEAD,OPTIONS`, and `POST` on
  `/**/git-upload-pack`). Every other method has no rule and is refused by the default.
- **Balanced** (sbx's own preset: about 195 allow rules for any method on port 443): a sandbox deny
  always beats an allow, even a narrower one (seen live), so the engine cannot carve an allow out of a
  deny. It denies every inherited rule that covers nothing the creature may reach, leaves its deny off
  for the ones that do, and denies the sending methods instead: `PUT,PATCH,DELETE,TRACE` on the host,
  `POST` on every path but a git fetch's (one rule, a path glob with an alternation of character
  classes: `/**/{[!g]*,*[!k],*[!c]k,…,*[!/]git-upload-pack}`), and `POST /`. A Balanced wildcard that
  covers a host the creature may reach (`**.github.com:443` covers `github.com`) is replaced by deny
  patterns for everything else it covers (`**.*.github.com`; for a host below the wildcard, label
  patterns such as `**.[!r]*.githubusercontent.com`, `**.r[!a]*.githubusercontent.com`, …). Both
  forms were checked with `sbx policy check` and with real traffic.

Methods outside sbx's list (`GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS, CONNECT, TRACE, ANY`)
cannot be named in a rule, so on a Balanced machine a request with an invented method (`MKCOL`, `FOO`)
to an everyday host passes the global allow; on a deny-all machine it is refused.

A plain host rule would open every TCP port, so the node writes one only for an explicit `host:port`.
An inherited exact host with no port (all ports) that covers a host the creature itself names is still
refused at the raise (`egress-conflict`): narrowing it would open every port of that host. UDP is
refused outright. Names under `.internal` and `.localhost` reach the machine itself and are refused.

## A refused host becomes one question

`sbx policy log <name> --json` is the egress log: one row per refused host and port with a count and
the first and last time. `GET /workshops/{id}` carries it as `refusals.connections`. After every
command the creature runs in its workshop, the engine reads it (about 0.3 s) and compares the counts
with the last look (`reach.json` in the workshop's state):

- a host on port 80 or 443 it may not reach raises one question at the porch: let it read from there;
- a refused request to a host it may read from is a refused send (the log does not say which method or
  path; on such a host only sending is ever refused) and raises its own question: let it send there too.

One question per creature, host and kind, never repeated once answered; nothing is ever let through
without an answer. The command's own result tells the creature the keeper was asked; the start of a
later tool result tells it the answer. An answer to let it through is applied at once as the engine's
own rules (recorded in `sbx-rules.json`, so the check at every wake keeps them, and listed with the
answer in `GET /workshops/{id}` `egress.allowed`); a re-make writes them again on the new sandbox. Names
under `.internal` and `.localhost`, raw addresses, other ports and UDP are never asked about.
`DELETE /workshops/{id}/reach/{host}` takes an answer back.

Rules are written and removed side by side: sbx took twelve adds or twelve removals at once on one
sandbox without a loss (0.75 s, where one after another took 3.3 s; `lab-policy` in sealed4's records).
Stale rules go before new ones are written, since sbx refuses a rule while the opposite one stands for
the same resource. The ids of a new rule come from what each add prints, one `Added rule <id>` per
resource in the order given, so no listing is read again after writing. One `policy ls <sandbox>` serves
for the machine's own rules too: it lists every global rule beside the sandbox's.

## How a workshop lives

- `sbx create` leaves the VM running; the node stops it once it is sealed.
- `sbx` has no `start`: `sbx exec` starts a stopped sandbox first (about 0.6 s) and prints a
  "sandbox started" line on stderr. The node wakes it with the command that seals it: as root it stops
  the SSH agent forwarder, removes its socket and checks it gone, then measures the disk (`df -Pk /`) and
  memory (`/proc/meminfo`). The forwarder is already running when that first command runs (seen live,
  and it stayed closed after), so nothing else runs before it. Beside that command the node reads sbx's
  approvals and the sandbox's rules, then dismisses and removes what it must before the first command:
  about 1 s from the health read to the command, where it was 2.3 s one step at a time.
- Reading a workshop (`GET /workshops/{id}`, its health) never runs a command inside: any command resets
  sbx's idle clock, so a client reading every few seconds would keep the VM awake for ever. Disk and
  memory are the last measurement, kept in `<state>/workshops/<id>/sbx-measured.json` with its time;
  the disk counts what earlier generations wrote and a re-make carried over (`carriedBytes`), so it
  reads the same before and after one.
- `sbx` stops a sandbox about 30 seconds after its last command ends. The node reads that as
  `resting` and wakes it for the next command. Nothing left running inside survives; the disk does.
- Killing the `sbx exec` client does not stop the command inside, so every command runs under the
  image's `timeout` with the same limit.
- Files written with `sbx cp` from Windows land root-owned and executable, so the node writes through
  `exec -i` and stdin instead, and the creature keeps owning its files.
- `sbx rm --force` deletes the sandbox with its disk, its scoped rules, secrets and pending approvals.

## One workshop, more than one folder

A creature has one workshop and all its work runs inside it, project threads included. sbx shares a
folder only when a sandbox is made, so when a sealed creature is given a thread in a folder its
workshop does not share, the node makes the workshop again and keeps its disk:

1. It waits until none of the creature's turns is running (each running turn holds a lease under
   `<state>/workshops/<id>/turns/`; a turn that starts while the workshop is being made again waits).
2. `sbx stop`, then `sbx template save <sandbox> stead-<id>:<n>` (7.5 s the first time, under a second
   after), then `sbx create --pull never --kit-arg image=stead-<id>:<n>` with the `again/` kit and every
   folder shared (1.7 s), then the same sealing as a raise, then `sbx rm --force` of the old sandbox and
   `sbx template rm` of the template before it. About 11 s in all through a node.
3. Everything on the disk survives: files anywhere in `/home/agent`, packages the creature installed,
   files written as root under `/usr/local` and `/opt`.

A sandbox keeps running after the template it was made from is removed, but it cannot be saved again
(`getting base image ... not found`), so the node keeps exactly that one template per re-made workshop
and removes it with the workshop. It holds what the workshop wrote to its own disk (about 190 MB for one
with Xvfb and ImageMagick and 50 MiB of its own files); the new sandbox's own layer starts near 2.5 MB.

A folder that may never be shared (a whole drive, the keeper's home, the engine's or Stead's state)
refuses the thread with `share-root`, `share-home` or `share-state`; a thread never runs on the host
instead. Each shared folder's `.git`, `.keywork` and `.stead` are shared read-only on top. Masking only
`.git/hooks` and `.git/config` works in sbx (a commit and a branch made inside then show on the host),
but a creature that can write `.git` can create `.git/commondir`, which points git at another config
and hooks dir, and a mount cannot mask a file that does not exist yet; so `.git` stays read-only.

## Awake for a turn, resting between

While one of a creature's turns runs, and once it has used its workshop, the node measures its disk and
memory inside it every 10 seconds (one `sbx exec`), so a server the creature started is still there for
its next command however long the model thinks, and once more as the turn ends; a workshop the keeper
stopped is never woken for it. Between turns it rests as before. An
awake VM costs one `docker-docklet` process of about 310 MB working set (250 MB private) on this machine
for a 4 GiB VM doing nothing much; a resting one costs none.

## The rules the node wrote

Every rule the node writes for a sandbox prints `Added rule <id>`; the node keeps those ids in
`<state>/workshops/<id>/sbx-rules.json`. At every wake, any other rule scoped to that sandbox (added by
hand, or through an sbx approval) is removed and named in `refusals.entries`; the kit's own rule
(`created_via: provisioned`) is kept. One deny is added by construction for the host path sbx forwards the
SSH agent through (`gateway.docker.internal:3129`). `sbx policy check` shows it, but it said "denied" for
that path, and for the proxy's own `:3128`, before any deny existed, so it cannot show whether that path
is governed by the policy at all; closing the forwarder at every wake stays the real protection.

## Pins and what is never scripted

- `sbx` is pinned to an exact qualified version. A different version is refused until it is
  qualified and the pin moves; a version older than one the node has already seen is refused as
  a downgrade (RUN-010).
- `sbx reset` deletes every sandbox and is refused by the adapter's command guard wherever the verb
  sits in the arguments.

## Qualifying a new `sbx`

Move `qualifiedSbxVersion` to the installed version, then run `bun scripts/qualify-sbx.ts --live`.
It raises one `stead-quill-<hex>` sandbox through the adapter, takes it through create, sealing,
start, a command, a file written and read, the display, a measure, stop and remove, and rewrites
`packages/engine/src/workshop/fixtures/sbx-lifecycle.transcript.json`, which the adapter's tests
replay. It never runs reset, prune, run or daemon, never touches the cloud, and changes no rule or
secret outside its own sandbox.

## Not qualified

- `running (not responding)` was never seen on 0.54.1 (the guest agent sits outside the container`exec` reaches); recovery is one stop and wake of that sandbox, never `sbx daemon restart`. When that
  fails, nothing tries again on its own: one question waits at the porch offering to wake it once more
  or to make it again from its disk. Making again an unresponsive sandbox was not seen, only a healthy one.
- The inner Docker disk (`DOCKER_SANDBOXES_DOCKER_SIZE`): the shell template runs no inner Docker.
- `sbx` forwards the host's SSH agent into every sandbox (`SSH_AUTH_SOCK=/run/ssh-agent.sock`). The node stops
  that forwarder and removes its socket at every wake; a creature with root inside could start its own
  forwarder to the host again, which was not tested because testing it means speaking to the host's agent.
- `sbx` keeps its own approvals queue: every refused host or method becomes a pending Allow or
  Dismiss in `sbx policy approval ls`, outside the node's gate.
