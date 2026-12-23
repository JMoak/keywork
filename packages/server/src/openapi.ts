import { contractVersion } from "./contract.ts";
import { engineEventTypes, serverEventTypes } from "./events.ts";
import { airlockFamily } from "./routes/airlock.ts";
import { askFamily } from "./routes/asks.ts";
import { campaignFamily } from "./routes/campaigns.ts";
import { changesFamily } from "./routes/changes.ts";
import { creatureProjectFamily } from "./routes/creature-projects.ts";
import { creatureFamily } from "./routes/creatures.ts";
import { deliveryFamily } from "./routes/deliveries.ts";
import { documentFamily } from "./routes/document.ts";
import { eventFamily } from "./routes/events.ts";
import type {
  HttpMethod,
  JsonSchema,
  OperationIdOf,
  RouteSpec,
  WorkspaceInfo,
} from "./routes/family.ts";
import { feedFamily } from "./routes/feed.ts";
import { fileFamily } from "./routes/files.ts";
import { flushFamily } from "./routes/flush.ts";
import { forgetFamily } from "./routes/forget.ts";
import { handoffFamily } from "./routes/handoffs.ts";
import { honourFamily } from "./routes/honours.ts";
import { jobFamily } from "./routes/jobs.ts";
import { ledgerFamily } from "./routes/ledger.ts";
import { lifecycleFamily } from "./routes/lifecycle.ts";
import { creatureMcpFamily } from "./routes/mcp.ts";
import { memoryFamily } from "./routes/memory.ts";
import { meshFamily } from "./routes/mesh.ts";
import { modelWaitFamily } from "./routes/model-waits.ts";
import { modelFamilyFor } from "./routes/models.ts";
import { notificationFamily } from "./routes/notifications.ts";
import { permissionFamily } from "./routes/permissions.ts";
import { promiseFamily } from "./routes/promises.ts";
import { queueFamily } from "./routes/queue.ts";
import { quietFamily } from "./routes/quiet.ts";
import { registerRoutineRoutes } from "./routes/routines.ts";
import { sceneFamily } from "./routes/scenes.ts";
import { sessionVerbFamily } from "./routes/session-verbs.ts";
import { sessionFamily } from "./routes/sessions.ts";
import { showFamily } from "./routes/show.ts";
import { spillFamily } from "./routes/spills.ts";
import { surfaceFamily } from "./routes/surfaces.ts";
import { themeFamily } from "./routes/themes.ts";
import { treeFamily } from "./routes/tree.ts";
import { workFamily } from "./routes/work.ts";
import { workshopFamily } from "./routes/workshops.ts";
import { worksiteFamily } from "./routes/worksites.ts";
import { workspaceFamily } from "./routes/workspace.ts";

export { contractMajorOf, contractVersion } from "./contract.ts";
export type { HttpMethod, JsonSchema, RouteSpec, WorkspaceInfo } from "./routes/family.ts";

export const routeFamilies = [
  documentFamily,
  campaignFamily,
  eventFamily,
  sessionFamily,
  askFamily,
  memoryFamily,
  airlockFamily,
  sessionVerbFamily,
  workspaceFamily,
  fileFamily,
  surfaceFamily,
  themeFamily,
  treeFamily,
  changesFamily,
  lifecycleFamily,
  permissionFamily,
  quietFamily,
  flushFamily,
  forgetFamily,
  queueFamily,
  spillFamily,
  creatureFamily,
  creatureProjectFamily,
  handoffFamily,
  worksiteFamily,
  honourFamily,
  sceneFamily,
  ledgerFamily,
  deliveryFamily,
  feedFamily,
  jobFamily,
  promiseFamily,
  creatureMcpFamily((host) => host.creatureMcp),
  registerRoutineRoutes(({ host }) => host.routines),
  modelFamilyFor(({ host }) => host.models),
  modelWaitFamily,
  notificationFamily,
  workshopFamily((host) => host.workshops),
  meshFamily((host) => host.mesh),
  showFamily((host) => host.show),
  workFamily,
] as const;

export type Route = (typeof routeFamilies)[number]["routes"][number];

export type OperationId = OperationIdOf<typeof routeFamilies>;

export const routes: readonly Route[] = routeFamilies.flatMap(
  (family): readonly Route[] => family.routes,
);

export interface OpenApiDocument {
  openapi: "3.1.0";
  info: {
    title: string;
    version: string;
    "x-keywork-contract": string;
    description: string;
    workspace?: WorkspaceInfo;
  };
  servers: Array<{ url: string }>;
  paths: Record<string, Partial<Record<Lowercase<HttpMethod>, OpenApiOperation>>>;
  components: {
    schemas: Record<string, JsonSchema>;
    securitySchemes: Record<string, JsonSchema>;
  };
  security: Array<Record<string, string[]>>;
}

export interface OpenApiOperation {
  operationId: string;
  summary: string;
  parameters?: JsonSchema[];
  requestBody?: { required: true; content: { "application/json": { schema: JsonSchema } } };
  responses: Record<
    string,
    { description: string; content?: Record<string, { schema: JsonSchema }> }
  >;
  security?: Array<Record<string, string[]>>;
  deprecated?: true;
  "x-deprecated"?: string;
}

export function openApiDocument(
  serverUrl: string,
  version: string,
  workspace?: WorkspaceInfo,
): OpenApiDocument {
  const paths: OpenApiDocument["paths"] = {};
  for (const route of routes) {
    const item = paths[route.path] ?? {};
    item[route.method.toLowerCase() as Lowercase<HttpMethod>] = operationOf(route);
    paths[route.path] = item;
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "keywork",
      version,
      "x-keywork-contract": contractVersion,
      description:
        "The keywork workspace server: the in-process event bus over HTTP and SSE. Bound to 127.0.0.1 with a per-launch bearer token.",
      ...(workspace !== undefined && { workspace }),
    },
    servers: [{ url: serverUrl }],
    paths,
    components: {
      schemas: { BusEnvelope: envelopeSchema, Error: errorSchema },
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    },
    security: [{ bearer: [] }],
  };
}

const envelopeSchema: JsonSchema = {
  type: "object",
  required: ["id", "ts", "sessionId", "type", "payload"],
  properties: {
    id: { type: "integer", minimum: 1 },
    ts: { type: "string", format: "date-time" },
    sessionId: { type: "string" },
    type: { type: "string", enum: [...engineEventTypes, ...serverEventTypes] },
    payload: {},
  },
};

const errorSchema: JsonSchema = {
  type: "object",
  required: ["error"],
  properties: { error: { type: "string" } },
};

const internalFault =
  "An internal fault: the handler failed in a way this server does not answer as a refusal. The body is `{ error }`, `internal fault: ` followed by the error's message, and the server writes the route and the error to its own log. Every route can answer it. Since contract 1.39; an older server ended the connection instead.";

export function operationOf(route: RouteSpec): OpenApiOperation {
  const responses: OpenApiOperation["responses"] = {};
  for (const [status, description] of Object.entries(route.responses)) {
    responses[status] = { description };
  }
  responses["500"] ??= { description: internalFault };
  return {
    operationId: route.operationId,
    summary: route.summary,
    ...(pathParametersOf(route.path).length > 0 && { parameters: pathParametersOf(route.path) }),
    ...(route.requestBody !== undefined && {
      requestBody: {
        required: true,
        content: { "application/json": { schema: route.requestBody } },
      },
    }),
    responses,
    ...(!route.authenticated && { security: [] }),
    ...(route.deprecated !== undefined && { deprecated: true, "x-deprecated": route.deprecated }),
  };
}

function pathParametersOf(path: string): JsonSchema[] {
  return [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name,
    in: "path",
    required: true,
    schema: { type: "string" },
  }));
}
