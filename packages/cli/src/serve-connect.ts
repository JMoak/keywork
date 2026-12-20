import {
  connectionDraftProblem,
  connectionEndpointProblem,
  connectionNameProblem,
  plainHttpRefusal,
} from "@keywork/engine";
import type {
  ModelConnectionField,
  ModelConnectionOutcome,
  ModelConnectionRefusal,
  ModelConnectionRequest,
  ModelsPort,
  StartingModelOutcome,
  StartingModelRequest,
} from "@keywork/server";
import { toError } from "@keywork/shared";
import type {
  ConnectionDraft,
  ConnectionsPort,
  ConnectionTarget,
  VerificationOutcome,
} from "@keywork/tui";
import { reservedNameOwner } from "./inference/builtins.ts";
import { keptOutOf } from "./inference/connections.ts";
import { type FirstModelSetup, noModelTalks, startingModelChanged } from "./setup-model.ts";

export interface ModelConnecting {
  connections: ConnectionsPort;
  firstModel: FirstModelSetup;
}

export function connectingModels(
  models: ModelsPort,
  connecting: ModelConnecting | undefined,
): ModelsPort {
  if (connecting === undefined) return models;
  return {
    ...models,
    connect: async (request) => {
      try {
        return await connectModel(request, connecting, models);
      } catch (cause) {
        throw new Error(keptOutOf(toError(cause).message, request.key));
      }
    },
    chooseStarting: (request) => chooseStartingModel(request, connecting.firstModel),
  };
}

type Refused = Extract<ModelConnectionOutcome, { refused: ModelConnectionRefusal }>;

type Drafted = { draft: ConnectionDraft; target: ConnectionTarget } | Refused;

async function connectModel(
  request: ModelConnectionRequest,
  { connections, firstModel }: ModelConnecting,
  models: ModelsPort,
): Promise<ModelConnectionOutcome> {
  const drafted = draftOf(request, connections);
  if ("refused" in drafted) return drafted;
  const { draft, target } = drafted;
  const unusable = draftRefusal(draft);
  if (unusable !== undefined) return unusable;
  const verification = await connections.verify(draft);
  if (!verification.ok)
    return refusal(
      "verification",
      keptOutOf(verification.reason, request.key),
      unverifiedField(verification, target),
    );
  await connections.save(draft, verification);
  const inventory = await (models.refresh?.() ?? models.list({}));
  return {
    connected: {
      connection: {
        name: draft.name,
        endpoint: draft.endpoint,
        verifiedAt: verification.at,
        models: verification.models,
      },
      choices: firstModel.choices(draft.name),
      cannotTalk: firstModel.cannotTalk(draft.name),
      starting: startingOf(firstModel, draft.name),
      models: inventory,
    },
  };
}

async function chooseStartingModel(
  { model, previous }: StartingModelRequest,
  firstModel: FirstModelSetup,
): Promise<StartingModelOutcome> {
  const problem = firstModel.check(model);
  if (problem !== undefined) return { refused: "unusable", error: problem };
  const { configured } = firstModel.standing();
  if (previous !== undefined && (previous ?? undefined) !== configured) return changed(configured);
  const unsaved = await firstModel.remember(model, configured);
  if (unsaved === startingModelChanged) return changed(firstModel.standing().configured);
  return unsaved === undefined ? { model } : { refused: "unusable", error: unsaved };
}

function draftOf(request: ModelConnectionRequest, connections: ConnectionsPort): Drafted {
  const target = connections.targets().find((candidate) => candidate.id === request.target);
  if (target === undefined)
    return refusal("target", `"${request.target}" is not a provider keywork connects`);
  if (request.name !== undefined && !target.nameEditable)
    return refusal("target", `${target.label} keeps its own name`, "name");
  if (request.endpoint !== undefined && !target.endpointEditable)
    return refusal("target", `${target.label} keeps its own address`, "endpoint");
  const base = connections.draftFor(target);
  const name = request.name ?? base.name;
  const owner = target.kind === "built-in" ? undefined : reservedNameOwner(name);
  if (owner !== undefined) return refusal("target", `${name} belongs to ${owner}`, "name");
  const draft: ConnectionDraft = {
    ...base,
    name,
    endpoint: (request.endpoint ?? base.endpoint).replace(/\/+$/, ""),
    apiKey: request.key ?? "",
    credential: request.key === undefined ? base.credential : "api-key",
    insecureTransport: false,
  };
  return { draft: allowedPlainHttp(draft, request, target), target };
}

function allowedPlainHttp(
  draft: ConnectionDraft,
  request: ModelConnectionRequest,
  target: ConnectionTarget,
): ConnectionDraft {
  const asked = target.endpointEditable && connectionDraftProblem(draft) === plainHttpRefusal;
  return asked && request.insecureTransport === true
    ? { ...draft, insecureTransport: true }
    : draft;
}

function draftRefusal(draft: ConnectionDraft): Refused | undefined {
  if (draft.endpoint === "" && draft.name !== "")
    return refusal("draft", "a connection needs an endpoint URL", "endpoint");
  const problem = connectionDraftProblem(draft);
  if (problem === undefined) return undefined;
  if (problem === plainHttpRefusal) return refusal("plain-http", problem, "endpoint");
  return refusal("draft", problem, draftField(draft));
}

function draftField(draft: ConnectionDraft): ModelConnectionField | undefined {
  if (connectionNameProblem(draft.name) !== undefined) return "name";
  if (connectionEndpointProblem(draft.endpoint) !== undefined) return "endpoint";
  return undefined;
}

function unverifiedField(
  failure: VerificationOutcome & { ok: false },
  target: ConnectionTarget,
): ModelConnectionField | undefined {
  if (failure.keyMissing === true || failure.status === 401 || failure.status === 403) return "key";
  if (!target.endpointEditable) return undefined;
  return failure.status === undefined || failure.status === 404 ? "endpoint" : undefined;
}

function refusal(
  refused: ModelConnectionRefusal,
  error: string,
  field?: ModelConnectionField,
): Refused {
  return { refused, error, ...(field !== undefined && { field }) };
}

function startingOf(firstModel: FirstModelSetup, provider: string) {
  const standing = firstModel.standing();
  const configured = standing.configured ?? null;
  if (standing.kind === "available") return { model: standing.reference, configured };
  const silent = firstModel.choices().length === 0 && firstModel.cannotTalk(provider).length > 0;
  return { model: null, configured, detail: silent ? noModelTalks(provider) : standing.reason };
}

function changed(configured: string | undefined): StartingModelOutcome {
  return { refused: "changed", error: startingModelChanged, configured: configured ?? null };
}
