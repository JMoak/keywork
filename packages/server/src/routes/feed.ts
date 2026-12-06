import {
  type FeedHostPort,
  type FeedItem,
  type FeedRefused,
  type FeedSetOut,
  feedAgesAfterSeenMs,
  feedKeepsSettled,
  feedListsAtMost,
  feedListsByDefault,
} from "@keywork/engine";
import { servedBy } from "./answers.ts";
import { json, type RouteFamily, type RouteSpec } from "./family.ts";

const itemShape =
  "An item is `{ id, seq, creature, about, title, state, line, needs, tier, held, stale, session, project, directory, delivery, files, set, at, stateAt, changedAt, settledAt, seenAt, openedAt, quietedAt, putAwayAt, aged }`, the shape `feed.item` carries and docs/events.md describes.";

const ageing = `The engine puts a settled item (\`delivered\`, \`replied\`, \`stopped\`, \`earned\`) away by itself ${feedAgesAfterSeenMs / 60_000} minutes after it was seen, and beyond ${feedKeepsSettled} settled items on the feed it puts the oldest away, seen or not; an item never seen is not aged, an item that needs the keeper never is, and one whose set stands out waits until it is taken in. Such a put-away fires \`feed.item\` with \`change: "put-away"\` and \`aged: true\` on the item. A thread in a bound project is aged here as any item, and also when that project's runtime ages its own item for it.`;

const unserved = "This host keeps no feed.";

const missing = "The feed holds no item with that id.";

export const feedRoutes = [
  {
    method: "GET",
    path: "/feed",
    operationId: "listFeed",
    summary: `The feed: one item for each piece of work of every creature in this workspace (a turn of a creature's own conversation, a thread, a chore run, a thread in a bound project), and one for each thing that has no session (a repair question, the memory inbox waiting for review, an honour), each added once and changed in place. \`{ items, gone, folded, seq, more }\`: \`items\` are the kept items whose \`seq\` is above \`after\` (every kept item when it is absent or 0), lowest \`seq\` first, at most \`limit\` (${feedListsByDefault} unless given, at most ${feedListsAtMost}); \`gone\` the ids of items that left the feed after \`after\` (folded or dropped with their creature), as far as the last 200 are remembered; \`folded\` how many put-away items each creature has folded out of the kept list (the memory inbox and the stead's own honours count under \`""\`); \`seq\` the cursor to pass as \`after\` next time; \`more\` true when \`limit\` cut the answer short. ${itemShape} ${ageing} The server keeps the feed for the workspace under the node's state, saved on every change, so it outlives a restart; it began empty with contract 1.44 and is never rebuilt from history. A console reads it on a cold start and follows \`feed.item\` after that. An item of a thread in a bound project is that project's runtime's own item for the thread, carried here as that runtime answers this server's visits: its \`session\` and every \`ref\` of its set are that runtime's. With \`?visitor=<workspace>\` the answer is instead the items of the project threads this server runs for that workspace's creatures, in the same shape and with the same cursor; that form is for the creature's own server, not for display. For display only: an item grants, widens and implies nothing, and a question is answered where it was asked. Since contract 1.44.`,
    authenticated: true,
    responses: {
      "200": "`{ items, gone, folded, seq, more }`.",
      "400": "`after` or `limit` is not a whole number of zero or more.",
      "503": unserved,
    },
  },
  {
    method: "POST",
    path: "/feed/{id}/seen",
    operationId: "seeFeedItem",
    summary:
      "The item was on screen while the keeper looked at the feed: `seenAt` is set and `feed.item` fires. Seen again before its state changes answers as it is and fires nothing. A change of state clears `seenAt`. Since contract 1.44.",
    authenticated: true,
    responses: { "200": "`{ item }`.", "404": missing, "503": unserved },
  },
  {
    method: "POST",
    path: "/feed/{id}/put-away",
    operationId: "putAwayFeedItem",
    summary:
      'The keeper put the item away: `putAwayAt` is set and `feed.item` fires with `change: "put-away"` (`aged` stays false: the engine sets it only when it puts an item away by age). It comes back by itself, with `putAwayAt` null, if its state changes later. The newest 200 put-away items are kept; older ones fold into `folded`. Since contract 1.44.',
    authenticated: true,
    responses: { "200": "`{ item }`.", "404": missing, "503": unserved },
  },
  {
    method: "POST",
    path: "/feed/{id}/quiet",
    operationId: "quietFeedItem",
    summary:
      "The keeper quieted the item: it still changes, but its `tier` reads `log` and `held` false until its state becomes `needs-you`, which ends the quiet by itself. `quietedAt` is set and `feed.item` fires. Since contract 1.44.",
    authenticated: true,
    responses: { "200": "`{ item }`.", "404": missing, "503": unserved },
  },
  {
    method: "DELETE",
    path: "/feed/{id}/quiet",
    operationId: "unquietFeedItem",
    summary:
      "The keeper ended an item's quiet: `quietedAt` is null again and `feed.item` fires. Since contract 1.44.",
    authenticated: true,
    responses: { "200": "`{ item }`.", "404": missing, "503": unserved },
  },
  {
    method: "POST",
    path: "/feed/{id}/set-out",
    operationId: "setOutFeedItem",
    summary:
      "The keeper pressed the item: its whole set comes out at once. Every ready thing of the set is set out again under the id it had, and every planned thing of the engine's default set is made a setting of the creature's on the item's session; each fires `show.proposed` on that session, as the creature's own would, so `shown` tells the creature what he opened. Setting out at his press spends none of the creature's settings an hour and is not held to twelve outside at once. `openedAt` is set and `feed.item` fires. An item whose set stands out already answers as it is. An item of a thread in a bound project is set out by that project's runtime, where its session and files are: this server passes the press on, and the settings it answers with are that runtime's (its `show.proposed` fires there, not here); when that runtime does not answer, nothing is set out (409, in words). Since contract 1.44.",
    authenticated: true,
    responses: {
      "200": "`{ item, settings }`: the item, and the settings now out for it.",
      "404": missing,
      "409":
        "The item has nothing to set out, or it runs in a bound project whose runtime did not answer.",
      "503": unserved,
    },
  },
  {
    method: "POST",
    path: "/feed/{id}/take-in",
    operationId: "takeInFeedItem",
    summary:
      'The keeper took the item\'s windows back in: every thing of its set that stands out goes back to ready, with `show.settled` (`outcome: "withdrawn"`, `by: "keeper"`, `ready: true`) and then `show.ready` for each. Nothing is settled and the creature is told nothing: a later set-out brings the same ids back. `feed.item` fires. An item of a thread in a bound project is taken in by that project\'s runtime, as it is set out there. Since contract 1.44.',
    authenticated: true,
    responses: {
      "200": "`{ item, settings }`: the item, and the settings now ready.",
      "404": missing,
      "409": "The item runs in a bound project whose runtime did not answer.",
      "503": unserved,
    },
  },
] as const satisfies readonly RouteSpec[];

export const feedFamily = {
  routes: feedRoutes,
  handlers: ({ host, log, streams }) => {
    if (host.feed !== undefined) {
      streams.add(host.feed.subscribe((change) => log.record("", "feed.item", change)));
    }
    const feed = servedBy((): FeedHostPort | undefined => host.feed, "the feed");
    return {
      listFeed: feed(async (port, request) => {
        const query = new URL(request.url).searchParams;
        const after = wholeNumberOf(query.get("after"), 0);
        const limit = wholeNumberOf(query.get("limit"), feedListsByDefault);
        if (after === undefined || limit === undefined)
          return json(400, { error: "after and limit are whole numbers of zero or more" });
        const bounded = Math.min(Math.max(limit, 1), feedListsAtMost);
        const visitor = query.get("visitor");
        return json(
          200,
          visitor === null
            ? await port.list(after, bounded)
            : await port.visiting(visitor, after, bounded),
        );
      }),
      seeFeedItem: feed(async (port, _request, { id = "" }) => itemAnswer(await port.seen(id))),
      putAwayFeedItem: feed(async (port, _request, { id = "" }) =>
        itemAnswer(await port.putAway(id)),
      ),
      quietFeedItem: feed(async (port, _request, { id = "" }) =>
        itemAnswer(await port.quiet(id, true)),
      ),
      unquietFeedItem: feed(async (port, _request, { id = "" }) =>
        itemAnswer(await port.quiet(id, false)),
      ),
      setOutFeedItem: feed(async (port, _request, { id = "" }) =>
        setOutAnswer(await port.setOut(id)),
      ),
      takeInFeedItem: feed(async (port, _request, { id = "" }) =>
        setOutAnswer(await port.takeIn(id)),
      ),
    };
  },
} satisfies RouteFamily<typeof feedRoutes>;

function wholeNumberOf(said: string | null, otherwise: number): number | undefined {
  if (said === null || said === "") return otherwise;
  return /^\d+$/.test(said) ? Number(said) : undefined;
}

function itemAnswer(item: FeedItem | undefined): Response {
  return item === undefined ? json(404, { error: missing }) : json(200, { item });
}

function setOutAnswer(answer: FeedSetOut | FeedRefused | undefined): Response {
  if (answer === undefined) return json(404, { error: missing });
  if ("refused" in answer) return json(409, answer);
  return json(200, answer);
}
