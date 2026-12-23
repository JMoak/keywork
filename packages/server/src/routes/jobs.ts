import type { JobsPort } from "../jobs.ts";
import { servedBy } from "./answers.ts";
import { json, type RouteFamily, type RouteSpec } from "./family.ts";

export const jobRoutes = [
  {
    method: "GET",
    path: "/jobs",
    operationId: "listJobs",
    summary:
      "Every conversation this server knows, in every bound project, newest first by `lastActivityAt`, and the projects themselves: `{ jobs, projects }`. A job is `{ session, project, creature, kind, title, createdAt, lastActivityAt, working, waiting, directory, branch?, model?, effort?, mode?, changes? }`. `session` is its id on the server that holds it, and `project` the bound project whose server that is, null for this one: every call about one session goes to the server that holds it, whose address is in that project's `server.json`. `creature` is a slug, null for a conversation with no creature; `kind` is `conversation` (a creature's one home conversation), `thread` (work it was given), `routine` (a chore's run) or `session` (no creature). `working`, `waiting`, `model`, `effort`, `mode` and `changes` mean what they mean on `GET /sessions`, except that `waiting` counts the requests of the job's sub-agents too, and that a job is also `working` while helpers its agent program sent off are still out, though its own reply is over. `branch` is what is checked out in `directory` now, absent when that is no repository, when no branch is checked out, and until it was read once. Sub-agents are not jobs, nor is a conversation about a ledger entry that has ended. A project is `{ project, name, root, branch?, answering, readAt }`, listed as soon as it is bound, before it has a job: `answering` says whether its server answered the last read, at `readAt`. While it does not, its jobs are as last read and none is `working`; one that was never read has `readAt` null, and is listed only when its folder is known from work done there. The answer never waits for a project, for git, or for a session file that has not changed: a project's rows and the branches are what was last read, reading this asks for newer ones in the background, and `jobs.changed` follows when they differ. A project's own server answers for itself, with every `project` null and no projects. With `?visitor=<workspace>` it answers only the jobs it runs for the creatures of that workspace and one project, itself; that is what the home reads. Since contract 1.47.",
    authenticated: true,
    responses: { "200": "`{ jobs, projects }`.", "503": "This host lists no jobs." },
  },
] as const satisfies readonly RouteSpec[];

export const jobFamily = {
  routes: jobRoutes,
  handlers: ({ host, log, streams }) => {
    if (host.jobs !== undefined) {
      streams.add(host.jobs.subscribe(() => log.record("", "jobs.changed", {})));
    }
    const jobs = servedBy((): JobsPort | undefined => host.jobs, "jobs");
    return {
      listJobs: jobs(async (port, request) => {
        const visitor = new URL(request.url).searchParams.get("visitor");
        return json(200, visitor === null ? await port.list() : await port.visiting(visitor));
      }),
    };
  },
} satisfies RouteFamily<typeof jobRoutes>;
