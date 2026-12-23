import { servedBy, unserved } from "./answers.ts";
import {
  bodyOf,
  fieldsOf,
  type JsonSchema,
  json,
  nonBlank,
  type RouteContext,
  type RouteFamily,
  type RouteSpec,
} from "./family.ts";

export interface ModelsFilter {
  node?: string;
}

export interface ModelsProbeRequest {
  endpoint: string;
  model?: string;
  behaviour?: boolean;
  refresh?: boolean;
}

export interface ModelTarget {
  endpoint: string;
  model: string;
}

export interface ModelLicenseRequest extends ModelTarget {
  license: string;
}

export interface ModelConnectionRequest {
  target: string;
  name?: string;
  endpoint?: string;
  key?: string;
  insecureTransport?: boolean;
}

export type ModelConnectionRefusal = "target" | "draft" | "plain-http" | "verification";

export type ModelConnectionField = "name" | "endpoint" | "key";

export type ModelConnectionOutcome =
  | { connected: object }
  | { refused: ModelConnectionRefusal; error: string; field?: ModelConnectionField };

export interface StartingModelRequest {
  model: string;
  previous?: string | null;
}

export type StartingModelOutcome =
  | { model: string }
  | { refused: "unusable"; error: string }
  | { refused: "changed"; error: string; configured: string | null };

export type ModelBenchRefusal = "busy" | "missing" | "unreachable" | "unrecognized" | "failed";

export type ModelBenchOutcome = { report: object } | { refused: ModelBenchRefusal; error: string };

export interface ModelsPort {
  list(filter: ModelsFilter): Promise<object>;
  refresh?(): Promise<object>;
  probe(request: ModelsProbeRequest): Promise<object>;
  connect?(request: ModelConnectionRequest): Promise<ModelConnectionOutcome>;
  chooseStarting?(request: StartingModelRequest): Promise<StartingModelOutcome>;
  acknowledge?(request: ModelLicenseRequest): Promise<object>;
  bench?(target: ModelTarget): Promise<ModelBenchOutcome>;
  lastBench?(target: ModelTarget): Promise<object | null>;
}

export type ModelsPortOf = (context: RouteContext) => ModelsPort | undefined;

const endpointSchema: JsonSchema = { type: "string", format: "uri", pattern: "^https?://" };

const modelSchema: JsonSchema = { type: "string", minLength: 1 };

const probeBody: JsonSchema = {
  type: "object",
  required: ["endpoint"],
  properties: {
    endpoint: endpointSchema,
    model: modelSchema,
    behaviour: { type: "boolean" },
    refresh: { type: "boolean" },
  },
  additionalProperties: false,
};

const connectionBody: JsonSchema = {
  type: "object",
  required: ["target"],
  properties: {
    target: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    endpoint: endpointSchema,
    key: { type: "string", format: "password", writeOnly: true },
    insecureTransport: { type: "boolean" },
  },
  additionalProperties: false,
};

const startingBody: JsonSchema = {
  type: "object",
  required: ["model"],
  properties: {
    model: modelSchema,
    previous: { type: ["string", "null"] },
  },
  additionalProperties: false,
};

const acknowledgementBody: JsonSchema = {
  type: "object",
  required: ["endpoint", "model", "license"],
  properties: {
    endpoint: endpointSchema,
    model: modelSchema,
    license: { type: "string", minLength: 1 },
  },
  additionalProperties: false,
};

const benchBody: JsonSchema = {
  type: "object",
  required: ["endpoint", "model"],
  properties: { endpoint: endpointSchema, model: modelSchema },
  additionalProperties: false,
};

export const modelRoutes = [
  {
    method: "GET",
    path: "/models",
    operationId: "listModels",
    summary:
      "Every model server this node knows, per node: servers the node manifests advertise, servers found by probing the known ports (11434 Ollama, 9931 llama-server, 8080, 1234 LM Studio, 8000 vLLM, 30000; the connect prompt's presets are the same four servers on the same ports) and fingerprinted by a native route, never by `/v1/models` alone, and, since contract 1.41, every local connection the keeper made (loopback, the tailnet or the LAN): `source: connection` with `connection` its name, the provider of `<connection>/<model>`, listed under the machine it runs on (this machine for loopback, the tailnet peer's host name for a tailnet address or MagicDNS name, else the host), merged into the probed row when both name one server. Each server carries its kind, fingerprint, source (`advertised`, `probed` or `connection`), `connection` (null for a server nobody connected) and health (`up | loading | saturated | down`); a server known only by `/v1/models` is kind `openai-compatible`, lists the models it names, and is asked once with one small tool-call request whether it calls tools. Each model carries `installed`, `loaded`, allocated context, `decodeTokensPerSecond` (measured from the latest turn it served on this node, or null; never a requirement), the classes it is eligible for (`strong | loop | decide | vision`) with what the others miss (`modalities` for `strong` and `loop` when its list says it does not both take and give text), its license and whether that license needs the keeper's acknowledgement, and its cost basis (`local_estimate` for local servers). A host that keeps license acknowledgements also gives each model `released` (the slate's release date, from which a model younger than 30 days reads as preview) and `acknowledgedAt` (when the keeper acknowledged its license, else null), fills a license the server does not report from the slate, and adds `market`: the cloud providers of the inference registry in the same columns (`kind` is the provider's name, `source: registry`, nothing installed or loaded, cost from the price table or null). A market row's health is `down` when the provider is disabled, has no credential, or refused its credential (401 or 403) on its latest turn, `up` once a turn it served answered, and `unverified` until then: listing a provider is not reaching it. A host with a default model also adds `inherits`: per class (`strong`, `loop`, `decide`, `vision`), what a creature or session whose policy says `inherit` gets, as `{ provider, model }` when the host's default model can serve the class, else `{ refused, detail }` with the IR-18 failure code (`missing-capability` for a default the class cannot use, `unconfigured` when the host has none). The class requirements of a local model are measurements of its mill, and since contract 1.41 only its tool calls must be known before a class admits it: an allocated context or decode speed nobody measured yet is learned in use and never refuses it, and a local model's tool calls not declared in keywork.json are asked of the server, never assumed; a cloud model is judged by what keywork.json or its provider's catalogue declares (context length, input modalities, tool calls), anything undeclared is unknown and never a shortfall, and decode speed is never asked of it, so a configured cloud default resolves unless a declared fact falls short; `detail` then names the model and the measurement. `decide` on a model with no decision endpoint or logprobs answers `{ provider, model, decider: builtin, detail }`: the built-in decider asks that model each question, and `detail` says so (since contract 1.20). Since contract 1.47 `agents` lists the agent programs on this machine that can work for a creature on a plan the keeper already pays for, each `{ id, label, program, version?, standing, detail?, models, modes?, plan? }`. `standing` is `ready`, `missing` (not installed), `signed-out` or `unknown`, and `detail` is the sentence to show for it; one that is `unknown` with no `detail` is still being asked, and `models.changed` follows its answer. `models` are `{ id, label, note?, efforts, startingEffort?, starting? }`, `starting` being the one the program itself starts on; a creature is put on one as `<agent id>/<model id>`. `modes` are the ways the program itself has of deciding what it may do and what it asks about, `{ id, label, note?, starting? }` in its own words and order, with the ones its keeper or his organization ruled out left away; `starting` marks his own settings for it, which a conversation follows until a mode is chosen for it (`mode` on a creature's project thread, `POST /sessions/{id}/mode`). It is absent when the program did not say. `plan` is `{ label?, windows, readAt }`: `windows` are its limits, `{ id, label, usedPercent, resetsAt?, model? }`, and there can be several at once, so the tightest is the one to show; `model` is the label of the one model a limit is for, and without it the limit covers the whole plan. `readAt` is when the reading was made, not when it was asked for, so show an old one as old, and after `resetsAt` its percentage is no longer true. The answer never waits for a program: it carries the last reading, a new one is asked for in the background, and `models.changed` with `reason: agents` follows when it says something else. No account name, address or id is ever in it. What a ready program last said is kept over a restart, so it is there from the first answer, as old as `readAt` says. `agents` is absent from a host that knows no such program, and until a first reading is in. `?node=` narrows to one node and leaves the market, the inherits and the agents out.",
    authenticated: true,
    responses: {
      "200":
        "`{ generatedAt, nodes: [{ node, servers: [{ kind, root, port, source, connection, auth, fingerprint, version, health, models }] }], market?, inherits?: { strong, loop, decide, vision }, conversation? }`. Since 1.31, a host-wide report may include `conversation`: `{ provider, model, mode: chat | tools, detail? }` or `{ refused, detail }`. Since 1.41 the mode is `chat` only when the model cannot call tools (its server answered the probe without calling the tool, refused a request offering tools, or is declared without them), never for its context, and `detail` then says why in one sentence; a chat-mode conversation is given no tools and a prompt that names none. A node-filtered report omits conversation. Neither selection mode proves a successful model response.",
      "503": "This host serves no model inventory.",
    },
  },
  {
    method: "POST",
    path: "/models/probe",
    operationId: "probeModels",
    summary:
      "Probe one endpoint now: fingerprint it by native route, read its inventory, and return the capability record of each model (or of `model` alone), cached with the server fingerprint so a version change re-probes. `refresh` ignores that cache, though not what the server is: once recognized, a server is remembered for five minutes (one known only by `/v1/models` is asked for that list alone, one an adapter knows is asked its own route first) and forgotten when it stops answering; `behaviour` also sends one small tool-call request to verify calls arrive in `tool_calls` before the model is admitted to tool classes. A server that answers only `/v1/models` comes back `unrecognized` with its listed ids and, since contract 1.41, a record per listed model with no capability marked from the listing (`behaviour` then marks its tool calls).",
    authenticated: true,
    requestBody: probeBody,
    responses: {
      "200":
        "`{ root, status: recognized | unrecognized | unreachable, fingerprint, health, records, listedOnly, detail }`.",
      "400": "The body is not `{ endpoint: http(s) URL, model?, behaviour?, refresh? }`.",
      "503": "This host serves no model inventory.",
    },
  },
  {
    method: "POST",
    path: "/models/refresh",
    operationId: "refreshModels",
    summary:
      "Reload saved model connections and configuration, then return the current model inventory in the GET /models shape. Since contract 1.41 every server also reloads them by itself within about a second of the keeper's keywork.json, auth.json or connections.json changing (a connection saved by `keywork connect` while it runs), and fires `models.changed` with `reason: connections`. Existing turns keep their bound provider. This accepts no credentials or configuration, grants no workspace trust, and does not test a model response. Available since contract 1.31.",
    authenticated: true,
    responses: {
      "200":
        "The refreshed GET /models inventory, including current inherited and conversation models. A chat-mode conversation may offer `projectCheck: { endpoint, model }` for an explicit short tool-call probe of that selected loopback model. Since contract 1.41 the refresh itself asks each connected local model whose tool calls are neither declared nor known yet, once per server fingerprint.",
      "400": "This operation accepts no request body.",
      "503": "This host cannot refresh model connections.",
    },
  },
  {
    method: "POST",
    path: "/models/connections",
    operationId: "connectModel",
    summary:
      "Connect a model provider without a terminal, as `keywork connect` does and no more. `target` is one of the providers it offers by key (`openrouter`, `openai`, `anthropic`), one of its local server presets (`ollama`, `lmstudio`, `llamacpp`, `vllm`), or `custom`, an OpenAI-compatible address; `name` and `endpoint` are taken only where `keywork connect` lets the keeper change them (a preset's, and a custom address's, which needs both), and a custom or preset name may not be a built-in provider's. `key` is optional: when given it is kept where keywork keeps provider keys (the system credential store unless keywork.json says `secretStore: plaintext`), under the connection's name, and it never appears in an answer, an error, an event or a log; when not, a provider that needs one uses the key already saved for it or its environment variable. The same checks then run: the name and address (plain `http` beyond this machine and the tailnet is refused until `insecureTransport: true` says the keeper allowed it), a key the provider needs, the provider's key check where it has one, and its model list. Only then is the connection saved, to keywork.json and connections.json, and the server reloads its connections and asks each connected local model whose tool calls are neither declared nor known whether it can use tools, as `POST /models/refresh` does. The answer says which of its models can be the starting model for new conversations: only those that take text and give text, never one whose list says it takes or gives only something else. It changes no starting model; `PUT /models/starting` does. Since contract 1.46.",
    authenticated: true,
    requestBody: connectionBody,
    responses: {
      "200":
        "`{ connection: { name, endpoint, verifiedAt, models }, choices, cannotTalk, starting, models }`: `models` in `connection` is every id the list reported; `choices` the `provider/model` references of this connection that can be the starting model; `cannotTalk` those its list says cannot hold a conversation; `starting` `{ model, configured, detail? }`, the model new conversations start on (null when none can, with `detail` saying why in one sentence) and the one keywork.json names (null for none); and the outer `models` the refreshed `GET /models` inventory.",
      "400":
        "The body is not `{ target, name?, endpoint?: http(s) URL, key?, insecureTransport? }`.",
      "422":
        "Nothing was saved: `{ error, refused, field? }`, where `refused` is `target` (not a provider `keywork connect` offers, or a name or address it keeps fixed), `draft` (the name or address is not usable), `plain-http` (plain http beyond this machine and the tailnet, until `insecureTransport: true`) or `verification` (no key to send, or the provider refused the key or the list, or did not answer); `error` says why in the words `keywork connect` uses, with any key left out. `field` is `name`, `endpoint` or `key` when the refusal concerns that one input, so a client can show it beside it without reading `error`: `name` for a missing, malformed, fixed or built-in name; `endpoint` for a missing, malformed or fixed address, plain http, and an address the keeper gave that did not answer or answered 404 for its model list; `key` for a key the provider needs and nobody gave, and a 401 or 403. It is absent when the refusal concerns no one input (an unknown `target`, a provider's own address failing, any other answer).",
      "503": "This host cannot connect model providers.",
    },
  },
  {
    method: "PUT",
    path: "/models/starting",
    operationId: "chooseStartingModel",
    summary:
      "Choose the starting model for new conversations, as `keywork connect` does once the keeper confirms one: `model` is a `provider/model` reference, written to keywork.json as `model` after the same check, and refused when its provider is not connected or has no key, or when its list says it does not take text and give text. `previous` is what the keeper saw as the starting model (null for none): when given and keywork.json names another by now, nothing changes. Existing conversations keep the model they are on. Since contract 1.46.",
    authenticated: true,
    requestBody: startingBody,
    responses: {
      "200": "`{ model }`: new conversations start on it.",
      "400": "The body is not `{ model, previous?: string | null }`.",
      "409":
        "The starting model changed since `previous`: `{ error, configured }`, with the one keywork.json names now (null for none). Nothing changed.",
      "422": "`model` cannot be the starting model: `{ error }` says why in one sentence.",
      "503": "This host cannot choose the starting model.",
    },
  },
] as const satisfies readonly RouteSpec[];

export const modelStewardshipRoutes = [
  {
    method: "POST",
    path: "/models/acknowledgements",
    operationId: "acknowledgeModelLicense",
    summary:
      "The keeper acknowledges a model's license (MODEL-049): `model` as `GET /models` lists it at `endpoint`, and the `license` it showed. The acknowledgement is kept in the node's state and answered as `{ model, license, acknowledgedAt }`; acknowledging the same model and license again answers the first acknowledgement. Until a license that needs acknowledgement is acknowledged, the model policy resolver refuses that model for every class with the IR-18 code `missing-capability` and the capability `license-acknowledgement`.",
    authenticated: true,
    requestBody: acknowledgementBody,
    responses: {
      "200": "`{ model, license, acknowledgedAt }`.",
      "400": "The body is not `{ endpoint: http(s) URL, model, license }`.",
      "503": "This host keeps no license acknowledgements.",
    },
  },
  {
    method: "POST",
    path: "/models/bench",
    operationId: "benchModel",
    summary:
      "Bench one model now, as `keywork models bench` does: at least three repeats of the replayed trace for a chat model (valid@1, tool-call accuracy, tokens and seconds per turn, decode tok/s, fallbacks) or of the labelled decisions for a hosted decision model (Brier, ECE, AUROC, threshold at target precision), every report carrying the server fingerprint. Answers when the bench finishes and keeps the report as the model's last; on a local server the measured decode speed is written to the model's capability record, which the `loop` class requires.",
    authenticated: true,
    requestBody: benchBody,
    responses: {
      "200":
        "The report, as `keywork models bench --json` prints it: `{ kind: chat | decide, reference, fingerprint, repeats, ... }`.",
      "400": "The body is not `{ endpoint: http(s) URL, model }`.",
      "404": "The endpoint does not serve that model.",
      "409": "That model is already on the bench.",
      "422": "The endpoint is not a server the bench can drive.",
      "500": "The bench failed; `error` says why.",
      "502": "The endpoint is unreachable.",
      "503": "This host runs no bench.",
    },
  },
  {
    method: "GET",
    path: "/models/bench",
    operationId: "readModelBench",
    summary:
      "The last bench report kept for one model, named by `?endpoint=&model=` as `POST /models/bench` took them: `{ report }`, where `report` is null until a bench there has finished.",
    authenticated: true,
    responses: {
      "200": "`{ report }`, null when the model has not been benched.",
      "400": "`endpoint` is not an http(s) URL or `model` is missing.",
      "503": "This host runs no bench.",
    },
  },
] as const satisfies readonly RouteSpec[];

const modelFamilyRoutes = [...modelRoutes, ...modelStewardshipRoutes] as const;

export function modelFamilyFor(portOf: ModelsPortOf): RouteFamily<typeof modelFamilyRoutes> {
  return {
    routes: modelFamilyRoutes,
    handlers: (context) => {
      const models = servedBy(() => portOf(context), "the model inventory");
      return {
        listModels: models(async (port, request) =>
          json(200, await port.list(modelsFilterOf(request))),
        ),
        refreshModels: models(async (port, request) => {
          if (port.refresh === undefined) return unserved("refreshing model connections");
          if (request.body !== null) return json(400, { error: "expected no request body" });
          return json(200, await port.refresh());
        }),
        connectModel: models(async (port, request) => {
          if (port.connect === undefined) return unserved("connecting model providers");
          const connection = connectionRequestOf(await bodyOf(request));
          if (connection === undefined) {
            return json(400, {
              error: "expected { target, name?, endpoint?: http(s) URL, key?, insecureTransport? }",
            });
          }
          const outcome = await port.connect(connection);
          return "connected" in outcome
            ? json(200, outcome.connected)
            : json(422, {
                error: outcome.error,
                refused: outcome.refused,
                ...(outcome.field !== undefined && { field: outcome.field }),
              });
        }),
        chooseStartingModel: models(async (port, request) => {
          if (port.chooseStarting === undefined) return unserved("choosing the starting model");
          const starting = startingRequestOf(await bodyOf(request));
          if (starting === undefined) {
            return json(400, { error: "expected { model, previous?: string | null }" });
          }
          const outcome = await port.chooseStarting(starting);
          if ("model" in outcome) return json(200, { model: outcome.model });
          return outcome.refused === "changed"
            ? json(409, { error: outcome.error, configured: outcome.configured })
            : json(422, { error: outcome.error });
        }),
        probeModels: models(async (port, request) => {
          const probe = probeRequestOf(await bodyOf(request));
          if (probe === undefined) {
            return json(400, {
              error: "expected { endpoint: http(s) URL, model?, behaviour?, refresh? }",
            });
          }
          return json(200, await port.probe(probe));
        }),
        acknowledgeModelLicense: models(async (port, request) => {
          if (port.acknowledge === undefined) return unserved("license acknowledgement");
          const acknowledgement = licenseRequestOf(await bodyOf(request));
          if (acknowledgement === undefined) {
            return json(400, { error: "expected { endpoint: http(s) URL, model, license }" });
          }
          return json(200, await port.acknowledge(acknowledgement));
        }),
        benchModel: models(async (port, request) => {
          if (port.bench === undefined) return unserved("the model bench");
          const target = modelTargetOf(await bodyOf(request));
          if (target === undefined) {
            return json(400, { error: "expected { endpoint: http(s) URL, model }" });
          }
          const outcome = await port.bench(target);
          return "report" in outcome
            ? json(200, outcome.report)
            : json(benchRefusalStatus[outcome.refused], { error: outcome.error });
        }),
        readModelBench: models(async (port, request) => {
          if (port.lastBench === undefined) return unserved("the model bench");
          const target = modelTargetOf(queryFieldsOf(request));
          if (target === undefined) {
            return json(400, { error: "expected ?endpoint=<http(s) URL>&model=<id>" });
          }
          return json(200, { report: await port.lastBench(target) });
        }),
      };
    },
  };
}

export function modelsFilterOf(request: Request): ModelsFilter {
  const node = nonBlank(new URL(request.url).searchParams.get("node"));
  return node === undefined ? {} : { node };
}

export function probeRequestOf(body: unknown): ModelsProbeRequest | undefined {
  const fields = fieldsOf<{
    endpoint: unknown;
    model: unknown;
    behaviour: unknown;
    refresh: unknown;
  }>(body);
  const endpoint = httpUrl(fields?.endpoint);
  if (fields === undefined || endpoint === undefined) return undefined;
  const model = nonBlank(fields.model);
  if (fields.model !== undefined && model === undefined) return undefined;
  if (!optionalBoolean(fields.behaviour) || !optionalBoolean(fields.refresh)) return undefined;
  return {
    endpoint,
    ...(model !== undefined && { model }),
    ...(fields.behaviour === true && { behaviour: true }),
    ...(fields.refresh === true && { refresh: true }),
  };
}

export function connectionRequestOf(body: unknown): ModelConnectionRequest | undefined {
  const fields = fieldsOf<{
    target: unknown;
    name: unknown;
    endpoint: unknown;
    key: unknown;
    insecureTransport: unknown;
  }>(body);
  const target = nonBlank(fields?.target);
  if (fields === undefined || target === undefined) return undefined;
  const name = nonBlank(fields.name);
  const endpoint = httpUrl(fields.endpoint);
  if (fields.name !== undefined && name === undefined) return undefined;
  if (fields.endpoint !== undefined && endpoint === undefined) return undefined;
  if (fields.key !== undefined && typeof fields.key !== "string") return undefined;
  if (!optionalBoolean(fields.insecureTransport)) return undefined;
  const key = typeof fields.key === "string" ? fields.key.trim() : "";
  return {
    target: target.trim(),
    ...(name !== undefined && { name: name.trim() }),
    ...(endpoint !== undefined && { endpoint }),
    ...(key !== "" && { key }),
    ...(fields.insecureTransport === true && { insecureTransport: true }),
  };
}

export function startingRequestOf(body: unknown): StartingModelRequest | undefined {
  const fields = fieldsOf<{ model: unknown; previous: unknown }>(body);
  const model = nonBlank(fields?.model);
  if (fields === undefined || model === undefined) return undefined;
  const { previous } = fields;
  if (previous !== undefined && previous !== null && typeof previous !== "string") return undefined;
  return { model: model.trim(), ...(previous !== undefined && { previous }) };
}

export function modelTargetOf(body: unknown): ModelTarget | undefined {
  const fields = fieldsOf<{ endpoint: unknown; model: unknown }>(body);
  const endpoint = httpUrl(fields?.endpoint);
  const model = nonBlank(fields?.model);
  return endpoint === undefined || model === undefined ? undefined : { endpoint, model };
}

export function licenseRequestOf(body: unknown): ModelLicenseRequest | undefined {
  const target = modelTargetOf(body);
  const license = nonBlank(fieldsOf<{ license: unknown }>(body)?.license);
  return target === undefined || license === undefined ? undefined : { ...target, license };
}

const benchRefusalStatus: Readonly<Record<ModelBenchRefusal, number>> = {
  busy: 409,
  missing: 404,
  unrecognized: 422,
  failed: 500,
  unreachable: 502,
};

function queryFieldsOf(request: Request): Record<string, string> {
  return Object.fromEntries(new URL(request.url).searchParams);
}

function httpUrl(value: unknown): string | undefined {
  const text = nonBlank(value);
  if (text === undefined) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? text : undefined;
  } catch {
    return undefined;
  }
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}
