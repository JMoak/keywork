import {
  type HeldPicture,
  type ImagePart,
  imageReferenceOf,
  imagesSent,
  type PromptOrigin,
  type QueuedPrompt,
  ResolutionError,
  type SendBehavior,
  SilentServerError,
  sentImagesJsonSchema,
  servedMessage,
} from "@keywork/engine";
import type { ServedSessionDetail, SessionDetail, SessionHost } from "../host.ts";
import {
  bodyOf,
  endedConversation,
  fieldsOf,
  type JsonSchema,
  json,
  missingSession,
  nonBlank,
  type RouteFamily,
  type RouteSpec,
} from "./family.ts";

const promptBody: JsonSchema = {
  type: "object",
  required: ["text"],
  properties: {
    text: {
      type: "string",
      description: "The keeper's words. They may be empty only beside at least one picture.",
    },
    behavior: { type: "string", enum: ["steer", "queue", "now"], default: "queue" },
    images: {
      ...sentImagesJsonSchema,
      description: "Pictures that go to the model with the text.",
    },
  },
  additionalProperties: false,
};

export type PromptBehavior = SendBehavior | "now";

const promptBehaviors: readonly PromptBehavior[] = ["steer", "queue", "now"];

const clientName = /^[A-Za-z0-9._-]{1,64}$/;

const injectBody: JsonSchema = {
  type: "object",
  required: ["text", "client"],
  properties: {
    text: { type: "string", minLength: 1 },
    client: { type: "string", pattern: clientName.source },
    frame: {
      type: "object",
      required: ["creature"],
      properties: { creature: { type: "string", pattern: clientName.source } },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
};

export const sessionRoutes = [
  {
    method: "GET",
    path: "/sessions",
    operationId: "listSessions",
    summary:
      "Session summaries, newest first, each carrying what a desk needs to say working, needs-you or back for a session no client has opened, from what this server already holds: `live` is true when the session is open in this server process (its agent loaded), as on `GET /sessions/{id}`; `working` is true while a turn runs, settles or has a prompt waiting in its queue here; `waiting` counts the asks pending on the session (`asks`) and names the tools they are for (`tools`); `changes`, present once a mutating call of the session has been announced on `changes.updated`, sums that listing as `{ files, added, deleted }` against the session-start baseline.",
    authenticated: true,
    responses: { "200": "The summaries." },
  },
  {
    method: "POST",
    path: "/sessions",
    operationId: "createSession",
    summary: "Create an empty session in this workspace.",
    authenticated: true,
    responses: { "201": "The new session's summary." },
  },
  {
    method: "GET",
    path: "/sessions/{id}",
    operationId: "readSession",
    summary:
      "One session with its messages. A picture in a message is told as `{ type: \"image\", mediaType, bytes, id }` and never with its bytes: `bytes` is its size once decoded, and `GET /sessions/{id}/images/{imageId}` gives the picture itself by that `id` (since contract 1.48; an older server sent `{ type, mediaType, data }` with the whole picture in base64). `asOf` is the latest /events id the messages already reflect, so a client that opened the stream first can drop buffered envelopes with `id <= asOf`. `summaries` marks the messages that are not prompts but folded history, each `{ index, entryId, kind }` with `index` into `messages` and `kind` either `compaction` or `branch_summary`, so a client draws a summary as a summary rather than as something the person typed. `flushes` marks the memory flushes the same way, each `{ index, entryId, facts }`: `messages[index]` is the prompt keywork sent to ask what was worth keeping (not a turn, never counted among the prompts `POST /sessions/{id}/restore` numbers), `messages[index + 1]` the model's reply, and `facts` the lines the reply kept, empty when nothing was worth keeping. `edits` says where the context edits of `POST /sessions/{id}/forget` sit, each `{ index, entryId, role, kind, text }`: `entryId` and `role` name the edited message, `kind` is `forgotten` (the message left `messages`, and `index` is where it sat, before the message that now follows it) or `rewritten` (it is `messages[index]`, carrying its replacement), and `text` is its own text before the edit (empty for a tool result). `reports` lists the one-line summaries a creature's finished threads sent to this conversation (`keywork.creature.report` entries: never prompts, never in the model context), each `{ index, entryId, at, text, origin, kind? }` with `index` the position in `messages` the entry was written before and `origin` the `{ kind: creature, creature, thread }` the live `extension.notice` carried, so a transcript draws the line after a reload exactly as it drew it live (since contract 1.10); `kind: frame` says `messages[index]` is the prompt an inject with `frame` wrote right after it, which a transcript draws as the creature line and never as a keeper prompt (since contract 1.11). A frame whose `origin` is `{ kind: \"answer\", callId, tool, verdict, reason?, note? }` is the keeper's answer to a question carried through a stop, in any session, drawn from those fields (`you allowed it once`) and never as the words it carries (since contract 1.41). A frame whose `origin` is `{ kind: \"reach\", host, sends }` is the keeper letting a sealed creature's workshop reach `host` (send there when `sends`), drawn from those fields (`you let it read from <host>`) and never as the words it carries (since contract 1.42). `outcomes` says how each turn ended, each `{ index, entryId, outcome, error?, madeWay?, delivery? }` with `messages[index]` the turn's prompt: `completed`, `interrupted` (stopped by an abort or a steer; it carries `madeWay: true` exactly when its live `turn.interrupted` did, which says the turn ended only to make way for words sent into the work and nobody stopped it, since contract 1.49), `failed` (with `error`, the message the turn failed on), or `shutdown` (the engine stopped while the turn ran: a server that shut down mid-turn records it, and a turn the engine died in reads as one, its prompt with no reply and no `turn_facts`, or, since contract 1.41, a turn with a `turn_progress` entry and no `turn_facts`). Whatever the turn had said and done stays in `messages` after its prompt: since contract 1.41 each message, tool call and tool result is written as it happens, so a turn the engine died in keeps everything up to the moment it stopped. A turn still running, a turn whose prompt was compacted away, and a turn settled before outcomes were kept carry no mark (since contract 1.32). A completed turn carries `delivery` exactly when its live `turn.completed` did, with the same value: the id of the delivery it made, or `null` when it made none, so a transcript read again marks which turns delivered. The turn's own record keeps it, so a delivery that has since folded out of `GET /creature-deliveries` still counts; a turn completed before contract 1.41 carries none. `live` is true when the session is open in this server process, or is a child its parent's `delegate` call is running. `queued` lists the prompts waiting behind the running turn, each `{ id, text, behavior, origin?, images? }` exactly as the latest `queue.changed` carried it, so a client that opens the session later shows them without waiting for the list to change. It is there whenever `live` is true, empty when nothing waits, and left out of a session that is not open here, which has no queue (since contract 1.49; an older server never sends it).",
    authenticated: true,
    responses: { "200": "The session.", "404": "No session has that id." },
  },
  {
    method: "POST",
    path: "/sessions/{id}/prompt",
    operationId: "promptSession",
    summary:
      "Append a user prompt and run a turn. `behavior` defaults to `queue`: when a turn is already running the prompt waits behind it, which is what Enter does in the terminal composer. `steer` interrupts the running turn and runs this prompt before anything queued. The turn that makes way ends with a `turn.interrupted` that carries `madeWay: true` (since contract 1.49): an agent program is not stopped and takes the words at its next pause, and a turn the engine works itself is cut short for them. `now` is the terminal's ctrl+enter: every prompt waiting in the queue is set aside (dropped from the queue and handed back in `setAside`, so a client can offer them again) and this one steers. When the policy would ask, a `gate.ask` event names the call and the turn waits on POST /asks/{callId}; an unanswered ask times out as a headless denial. Progress arrives on /events and a `session.state` envelope follows acceptance. `images` sends pictures with the words (since contract 1.48): at most 8, each `{ mediaType, data }` with `mediaType` one of `image/png`, `image/jpeg`, `image/gif` or `image/webp` and `data` its bytes in base64 with no `data:` prefix, at most 5 MiB once decoded and really a picture of that kind. `text` may then be empty. They reach the model with the words, whether the turn starts now, steers or waits in the queue. Each is kept once as a file in the session's own picture folder beside its log, and the log keeps the message with a reference to it. A model that takes no pictures refuses such a prompt (`422`), but a conversation that already holds pictures keeps working on it: each earlier picture is left out of what that model is sent and a line saying a picture was there stands in its place, while the picture stays kept for a model that can see it.",
    authenticated: true,
    requestBody: promptBody,
    responses: {
      "202":
        'The prompt was accepted; `queued` says whether it waits behind a running turn, and with `behavior: "now"`, `setAside` lists the prompts taken off the queue as `queue.changed` carried them. When pictures were sent, `images` tells each as `GET /sessions/{id}` will, `{ type: "image", mediaType, bytes, id }`, in the order sent. Watch /events for the turn.',
      "400":
        'The body is not `{ text, behavior?: "steer" | "queue" | "now", images? }`; when `images` is at fault, `error` says which picture and why in one sentence.',
      "404": "No session has that id.",
      "409":
        "The session is a ledger conversation that has ended, so it takes no prompt; or no model can answer it yet: `{ error, refused }`, `error` a plain sentence naming what is missing (no model connected, several and none chosen, a model with no credential, a local model server that does not answer) and `refused` its IR-18 code, or `unreachable` for a server that does not answer (since contract 1.41). A creature's session asks its local model server whether it answers before every prompt it accepts, whether or not the model's tool support is already known, so a silent server is refused here rather than failing the turn after it was accepted.",
      "422":
        'The prompt carries `images` and the session\'s model takes none: `{ error, refused: "images" }`, `error` one sentence naming the model. Nothing was queued and nothing set aside (since contract 1.48).',
    },
  },
  {
    method: "GET",
    path: "/sessions/{id}/images/{imageId}",
    operationId: "readSessionImage",
    summary:
      "One picture of this session, by the `id` a message part, `turn.started` or the answer to the prompt told it under. The answer is the picture itself, not JSON: its bytes as the body, its `mediaType` as `content-type`, never cached. Only a picture a message in this session's log still holds is served: one whose message was forgotten or rewritten (`POST /sessions/{id}/forget`) is gone from the log and from here, and so is every picture of a removed session. A picture whose file is missing or cut short is still told in the messages and answers `404` here. A picture still waiting in the queue has no message yet and is not served until its turn starts. Since contract 1.48.",
    authenticated: true,
    responses: {
      "200": "The picture's bytes.",
      "404":
        'No session has that id, or `{ error: "no picture has that id in this session" }`, or `{ error: "that picture\'s file is missing, so it cannot be shown" }`.',
    },
  },
  {
    method: "POST",
    path: "/sessions/{id}/inject",
    operationId: "injectPrompt",
    summary:
      'Submit a prompt from a client outside keywork, such as a voice assistant or another LLM window. It runs exactly like a typed prompt: it starts a turn when the session is idle and joins the back of the queue when a turn is running. `turn.started` and `queue.changed` carry `origin: { kind: "external", client }`, the turn answers to the same permission policy and ask queue, and any memory note it proposes is staged with provenance `untrusted`. With `frame: { creature }` the text is a frame the creature answers, never a keeper prompt (since contract 1.11): the origin is `{ kind: "creature", creature, thread }` with `thread` this session, a `keywork.creature.report` entry with `kind: frame` is written before the prompt so `GET /sessions/{id}` marks it under `reports` with the prompt at `messages[index]`, the live `extension.notice` carries `detail.kind: frame`, and the session takes the creature name as its title until the first reply of the creature titles it.',
    authenticated: true,
    requestBody: injectBody,
    responses: {
      "202": "The prompt was accepted; `queued` is true when it waits behind a running turn.",
      "400": "The body is not `{ text, client, frame?: { creature } }`.",
      "404": "No session has that id.",
      "409": "The session is a ledger conversation that has ended, so it takes no prompt.",
    },
  },
  {
    method: "POST",
    path: "/sessions/{id}/abort",
    operationId: "abortSession",
    summary:
      "Interrupt the session's running turn, if any. When none runs, the helpers its agent program sent off that are still out are stopped instead (since contract 1.47).",
    authenticated: true,
    responses: {
      "200": "Whether anything was stopped.",
      "404": "No session has that id.",
    },
  },
] as const satisfies readonly RouteSpec[];

export const sessionFamily = {
  routes: sessionRoutes,
  handlers: ({ host }) => ({
    listSessions: async () => json(200, { sessions: await host.list() }),
    createSession: async () => json(201, await host.create()),
    readSession: async (_request, { id }) => {
      const session = await host.read(id ?? "");
      return session === undefined ? missingSession() : json(200, servedDetail(session));
    },
    readSessionImage: async (_request, { id, imageId }) => {
      const held = await host.image(id ?? "", decodeURIComponent(imageId ?? ""));
      if (held === "missing") return missingSession();
      if (held === "unknown-image") {
        return json(404, { error: "no picture has that id in this session" });
      }
      if (held === "missing-file") {
        return json(404, { error: "that picture's file is missing, so it cannot be shown" });
      }
      return picture(held);
    },
    promptSession: async (request, { id }) => {
      const prompt = promptOf(await bodyOf(request));
      if ("refused" in prompt) return json(400, { error: prompt.refused });
      const outcome = await answeredByAModel(() => prompted(host, id ?? "", prompt));
      if (outcome instanceof ResolutionError) {
        return json(409, { error: outcome.message, refused: outcome.failure.code });
      }
      if (outcome instanceof SilentServerError) {
        return json(409, { error: outcome.message, refused: "unreachable" });
      }
      if (outcome === "ended") return endedConversation();
      if (outcome === "missing") return missingSession();
      if ("refused" in outcome) return json(422, { error: outcome.refused, refused: "images" });
      return json(202, {
        sessionId: id,
        accepted: true,
        queued: outcome.queued,
        behavior: prompt.behavior,
        ...(outcome.setAside !== undefined && { setAside: outcome.setAside }),
        ...(prompt.images.length > 0 && { images: prompt.images.map(imageReferenceOf) }),
      });
    },
    injectPrompt: async (request, { id }) => {
      const injection = injectionOf(await bodyOf(request));
      if (injection === undefined) {
        return json(400, {
          error: "the body must be { text: string, client: string, frame?: { creature: string } }",
        });
      }
      const outcome = await host.inject(id ?? "", injection.text, originOf(injection, id ?? ""));
      if (outcome === "ended") return endedConversation();
      return outcome === "missing"
        ? missingSession()
        : json(202, { sessionId: id, accepted: true, queued: outcome === "queued" });
    },
    abortSession: async (_request, { id }) => {
      const outcome = await host.abort(id ?? "");
      return outcome === "missing"
        ? missingSession()
        : json(200, { sessionId: id, interrupted: outcome === "aborted" });
    },
  }),
} satisfies RouteFamily<typeof sessionRoutes>;

interface Prompt {
  text: string;
  behavior: PromptBehavior;
  images: readonly ImagePart[];
}

const promptShape = 'the body must be { text: string, behavior?: "steer" | "queue" | "now" }';

function promptOf(body: unknown): Prompt | { refused: string } {
  const fields = fieldsOf<{ text: unknown; behavior: unknown; images: unknown }>(body);
  const sent = imagesSent(fields?.images);
  if ("refused" in sent) return sent;
  const { images } = sent;
  const text = images.length > 0 ? wordsBeside(fields?.text) : nonBlank(fields?.text);
  const behavior = fields?.behavior ?? "queue";
  if (text === undefined || !isPromptBehavior(behavior)) return { refused: promptShape };
  return { text, behavior, images };
}

function wordsBeside(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  return text.trim() === "" ? "" : text;
}

interface Accepted {
  queued: boolean;
  setAside?: readonly QueuedPrompt[];
}

async function prompted(
  host: SessionHost,
  id: string,
  { text, behavior, images }: Prompt,
): Promise<Accepted | { refused: string } | "missing" | "ended"> {
  const refused = images.length > 0 ? await host.refusesImages?.(id) : undefined;
  if (refused !== undefined) return { refused };
  const setAside = behavior === "now" ? await host.queue.setAside(id) : undefined;
  if (setAside === "missing") return "missing";
  const outcome = await host.prompt(id, text, sendBehaviorOf(behavior), images);
  if (outcome === "missing" || outcome === "ended") return outcome;
  return { queued: outcome === "queued", ...(setAside !== undefined && { setAside }) };
}

type ModelRefusal = ResolutionError | SilentServerError;

async function answeredByAModel<Outcome>(
  prompting: () => Promise<Outcome>,
): Promise<Outcome | ModelRefusal> {
  try {
    return await prompting();
  } catch (cause) {
    if (cause instanceof ResolutionError || cause instanceof SilentServerError) return cause;
    throw cause;
  }
}

function servedDetail(session: SessionDetail): ServedSessionDetail {
  return { ...session, messages: session.messages.map(servedMessage) };
}

function picture({ mediaType, bytes }: HeldPicture): Response {
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": mediaType,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}

function isPromptBehavior(value: unknown): value is PromptBehavior {
  return (promptBehaviors as readonly unknown[]).includes(value);
}

function sendBehaviorOf(behavior: PromptBehavior): SendBehavior {
  return behavior === "now" ? "steer" : behavior;
}

interface Injection {
  text: string;
  client: string;
  creature?: string;
}

function injectionOf(body: unknown): Injection | undefined {
  const fields = fieldsOf<{ text: unknown; client: unknown; frame: unknown }>(body);
  const text = nonBlank(fields?.text);
  const client = fields?.client;
  if (text === undefined || typeof client !== "string" || !clientName.test(client))
    return undefined;
  if (fields?.frame === undefined) return { text, client };
  const creature = fieldsOf<{ creature: unknown }>(fields.frame)?.creature;
  if (typeof creature !== "string" || !clientName.test(creature)) return undefined;
  return { text, client, creature };
}

function originOf(injection: Injection, thread: string): PromptOrigin {
  return injection.creature === undefined
    ? { kind: "external", client: injection.client }
    : { kind: "creature", creature: injection.creature, thread };
}
