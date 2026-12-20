import {
  anthropicHeaders,
  connectionDraftProblem,
  type FetchLike,
  isLoopbackEndpoint,
} from "@keywork/engine";
import {
  type ConnectionConfig,
  type ConnectionProtocol,
  connectionProtocols,
  type KeyworkConfig,
} from "@keywork/shared";
import type {
  ConnectionDraft,
  ConnectionsPort,
  ConnectionTarget,
  CredentialChoice,
  RemovalReceipt,
  SavedConnection,
} from "@keywork/tui";
import {
  type Credential,
  type CredentialMap,
  deleteCredential,
  type SecretKeeping,
  saveCredential,
} from "../auth-store.ts";
import { updateUserConfig } from "../user-config.ts";
import {
  type ApiKeyAuth,
  type BuiltInProvider,
  builtInProvider,
  builtInProviders,
  localTemplates,
} from "./builtins.ts";
import { forgetObservation, type ObservationMap, recordObservation } from "./observations.ts";
import { type VerificationReport, verifyEndpoint } from "./verify.ts";

export interface ConnectionsDeps {
  env: Record<string, string | undefined>;
  userDir: string;
  config: () => KeyworkConfig;
  credentials: () => CredentialMap;
  secrets?: (() => SecretKeeping | undefined) | undefined;
  observations: () => ObservationMap;
  changed: () => Promise<void>;
  fetchFn?: FetchLike | undefined;
  now?: (() => Date) | undefined;
}

export function connectionsPort(deps: ConnectionsDeps): ConnectionsPort {
  return {
    targets: () => [...builtInTargets(), ...localTargets(), customTarget],
    findLocal: () => findLocal(deps),
    saved: () => savedRows(deps),
    draftFor: (target) =>
      "kind" in target ? draftFromTarget(target) : draftFromSaved(target, deps),
    verify: async (draft) => {
      const at = () => (deps.now?.() ?? new Date()).toISOString();
      const problem = connectionDraftProblem(draft);
      if (problem !== undefined) return { ok: false, at: at(), reason: problem };
      const missing = missingKeyProblem(draft, deps);
      if (missing !== undefined) return { ok: false, at: at(), reason: missing, keyMissing: true };
      const report = await verifyDraft(draft, deps);
      if (!report.ok) await rememberFailure(draft.name, report, deps);
      return report;
    },
    save: async (draft, verification) => {
      await persistDraft(draft, deps);
      await recordObservation(
        draft.name,
        {
          verifiedAt: verification.at,
          modelsReportedAt: verification.at,
          models: verification.models,
          cannotTalk: verification.cannotTalk,
          lastFailure: undefined,
        },
        deps.userDir,
      );
      await deps.changed();
    },
    remove: async (name) => {
      const receipt = await removeConnection(name, deps);
      await deps.changed();
      return receipt;
    },
  };
}

export function keptOutOf(text: string, key: string | undefined): string {
  return key === undefined || key === "" ? text : text.split(key).join("…");
}

const localDiscoveryTimeoutMs = 1_500;

async function findLocal(deps: ConnectionsDeps) {
  const observations = await Promise.all(
    localTargets().map(async (target) => {
      const report = await verifyEndpoint({
        endpoint: target.endpoint,
        headers: {},
        fetchFn: deps.fetchFn,
        timeoutMs: localDiscoveryTimeoutMs,
      });
      return report.ok && report.models.length > 0 ? [{ target, models: report.models }] : [];
    }),
  );
  return observations.flat();
}

const customTarget: ConnectionTarget = {
  id: "custom",
  label: "Custom endpoint",
  kind: "custom",
  name: "",
  endpoint: "",
  protocol: "chat-completions",
  credential: "none",
  endpointEditable: true,
  nameEditable: true,
};

function builtInTargets(): ConnectionTarget[] {
  return builtInProviders.flatMap((provider) => {
    if (provider.auth.kind !== "api-key" || provider.protocol === "bedrock-converse") return [];
    return [
      {
        id: provider.name,
        label: provider.label,
        kind: "built-in" as const,
        name: provider.name,
        endpoint: provider.endpoint,
        protocol: provider.protocol,
        credential: "api-key" as const,
        endpointEditable: false,
        nameEditable: false,
        keyUrl: provider.auth.keyUrl,
      },
    ];
  });
}

function localTargets(): ConnectionTarget[] {
  return localTemplates.map((template) => ({
    id: template.name,
    label: template.label,
    kind: "local" as const,
    name: template.name,
    endpoint: template.endpoint,
    protocol: "chat-completions" as const,
    credential: "none" as const,
    endpointEditable: true,
    nameEditable: true,
  }));
}

function draftFromTarget(target: ConnectionTarget): ConnectionDraft {
  return {
    name: target.name,
    endpoint: target.endpoint,
    protocol: target.protocol,
    credential: target.credential,
    apiKey: "",
    insecureTransport: false,
  };
}

function draftFromSaved(saved: SavedConnection, deps: ConnectionsDeps): ConnectionDraft {
  const connection = deps.config().connections?.[saved.name];
  const builtIn = builtInProvider(saved.name);
  if (connection === undefined) {
    return {
      name: saved.name,
      endpoint: builtIn?.endpoint ?? saved.endpoint,
      protocol: connectionProtocolOf(builtIn?.protocol ?? saved.protocol),
      credential: "api-key",
      apiKey: "",
      insecureTransport: false,
    };
  }
  const source = connection.credential ?? defaultCredentialSource(connection.endpoint);
  return {
    name: saved.name,
    endpoint: connection.endpoint,
    protocol: connection.protocol ?? "chat-completions",
    credential: credentialChoiceOf(source),
    apiKey: "",
    insecureTransport: connection.insecureTransport ?? false,
  };
}

function connectionProtocolOf(protocol: string): ConnectionProtocol {
  const known = connectionProtocols.find((candidate) => candidate === protocol);
  return known ?? "chat-completions";
}

function credentialChoiceOf(source: string): CredentialChoice {
  if (source === "saved") return "api-key";
  if (source === "none") return "none";
  return `env:${source.slice("env:".length)}`;
}

function savedRows(deps: ConnectionsDeps): SavedConnection[] {
  const config = deps.config();
  const credentials = deps.credentials();
  const observations = deps.observations();
  const connections = Object.entries(config.connections ?? {}).map(([name, connection]) =>
    connectionRow(name, connection, credentials, observations[name]),
  );
  const builtIns = builtInProviders.flatMap((provider) => {
    const credential = builtInCredentialLabel(provider, credentials, deps.env);
    return credential === undefined
      ? []
      : [builtInRow(provider, credential, observations[provider.name])];
  });
  return [...builtIns, ...connections];
}

function connectionRow(
  name: string,
  connection: ConnectionConfig,
  credentials: CredentialMap,
  observation: ObservationMap[string] | undefined,
): SavedConnection {
  const source = connection.credential ?? defaultCredentialSource(connection.endpoint);
  const credential =
    source === "none"
      ? "no credential"
      : source === "saved"
        ? credentials[name]?.type === "api_key"
          ? "saved key"
          : "saved key missing"
        : source;
  return {
    name,
    endpoint: connection.endpoint,
    protocol: connection.protocol ?? "chat-completions",
    credential,
    builtIn: false,
    enabled: connection.enabled ?? true,
    ...observationFacts(observation),
  };
}

function builtInRow(
  provider: BuiltInProvider,
  credential: string,
  observation: ObservationMap[string] | undefined,
): SavedConnection {
  return {
    name: provider.name,
    endpoint: provider.endpoint,
    protocol: provider.protocol,
    credential,
    builtIn: true,
    enabled: true,
    ...observationFacts(observation),
  };
}

function builtInCredentialLabel(
  provider: BuiltInProvider,
  credentials: CredentialMap,
  env: Record<string, string | undefined>,
): string | undefined {
  const saved = credentials[provider.name];
  switch (provider.auth.kind) {
    case "api-key":
      return builtInKey(provider.auth, saved, env)?.label;
    case "oauth":
      return saved?.type === "oauth" ? "ChatGPT sign-in" : undefined;
    case "aws-sigv4":
      return presentIn(env, "AWS_ACCESS_KEY_ID") ? "AWS environment" : undefined;
  }
}

function observationFacts(
  observation: ObservationMap[string] | undefined,
): Pick<SavedConnection, "verifiedAt" | "modelsReportedAt" | "modelCount" | "lastFailure"> {
  if (observation === undefined) return {};
  return {
    ...(observation.verifiedAt !== undefined && { verifiedAt: observation.verifiedAt }),
    ...(observation.modelsReportedAt !== undefined && {
      modelsReportedAt: observation.modelsReportedAt,
    }),
    ...(observation.models !== undefined && { modelCount: observation.models.length }),
    ...(observation.lastFailure !== undefined && { lastFailure: observation.lastFailure }),
  };
}

function missingKeyProblem(draft: ConnectionDraft, deps: ConnectionsDeps): string | undefined {
  if (draft.credential === "none" || keyFor(draft, deps) !== undefined) return undefined;
  if (draft.credential !== "api-key") return `${envVariableOf(draft.credential)} isn't set`;
  const auth = builtInProvider(draft.name)?.auth;
  return auth?.kind === "api-key"
    ? `${draft.name} needs an API key · paste one or set ${auth.ambientVariable}`
    : `${draft.name} needs an API key`;
}

async function verifyDraft(
  draft: ConnectionDraft,
  deps: ConnectionsDeps,
): Promise<VerificationReport> {
  const key = keyFor(draft, deps);
  const report = await verifyEndpoint({
    endpoint: draft.endpoint,
    headers: authHeaders(draft.protocol, key),
    keyCheckPath: keyCheckPathOf(draft.name),
    ...(deps.fetchFn !== undefined && { fetchFn: deps.fetchFn }),
    ...(deps.now !== undefined && { now: deps.now }),
  });
  return key === undefined ? report : withRefusedKeyNamed(draft.name, withoutKey(report, key));
}

function withoutKey(report: VerificationReport, key: string): VerificationReport {
  return report.ok ? report : { ...report, reason: keptOutOf(report.reason, key) };
}

function withRefusedKeyNamed(name: string, report: VerificationReport): VerificationReport {
  if (report.ok || (report.status !== 401 && report.status !== 403)) return report;
  return { ...report, reason: `${name} refused the key · ${report.reason}` };
}

function authHeaders(
  protocol: ConnectionProtocol,
  key: string | undefined,
): Record<string, string> {
  if (protocol === "anthropic-messages") return anthropicHeaders(key);
  return key === undefined ? {} : { authorization: `Bearer ${key}` };
}

function keyCheckPathOf(name: string): string | undefined {
  const auth = builtInProvider(name)?.auth;
  return auth?.kind === "api-key" ? auth.keyCheckPath : undefined;
}

function keyFor(draft: ConnectionDraft, deps: ConnectionsDeps): string | undefined {
  if (draft.credential === "none") return undefined;
  if (draft.credential !== "api-key") return envKey(deps.env, envVariableOf(draft.credential))?.key;
  if (draft.apiKey !== "") return draft.apiKey;
  return keyOnFile(draft.name, deps)?.key;
}

interface KeySource {
  label: string;
  key: string;
}

function keyOnFile(name: string, deps: ConnectionsDeps): KeySource | undefined {
  const saved = deps.credentials()[name];
  const auth = builtInProvider(name)?.auth;
  return auth?.kind === "api-key" ? builtInKey(auth, saved, deps.env) : savedKey(saved);
}

function builtInKey(
  auth: ApiKeyAuth,
  saved: Credential | undefined,
  env: Record<string, string | undefined>,
): KeySource | undefined {
  return envKey(env, auth.scopedVariable) ?? savedKey(saved) ?? envKey(env, auth.ambientVariable);
}

function savedKey(saved: Credential | undefined): KeySource | undefined {
  return saved?.type === "api_key" && saved.key !== ""
    ? { label: "saved key", key: saved.key }
    : undefined;
}

function envKey(env: Record<string, string | undefined>, variable: string): KeySource | undefined {
  const key = env[variable];
  return key === undefined || key === "" ? undefined : { label: variable, key };
}

function envVariableOf(credential: `env:${string}`): string {
  return credential.slice("env:".length);
}

async function persistDraft(draft: ConnectionDraft, deps: ConnectionsDeps): Promise<void> {
  if (draft.credential === "api-key" && draft.apiKey !== "") {
    await saveCredential(
      draft.name,
      { type: "api_key", key: draft.apiKey },
      deps.userDir,
      deps.secrets?.(),
    );
  }
  if (builtInProvider(draft.name) !== undefined) return;
  await updateUserConfig(
    (existing) => ({
      ...existing,
      connections: {
        ...existing.connections,
        [draft.name]: connectionConfigOf(draft, existing.connections?.[draft.name]),
      },
    }),
    deps.userDir,
  );
}

function connectionConfigOf(
  draft: ConnectionDraft,
  existing: ConnectionConfig | undefined,
): ConnectionConfig {
  const source = draft.credential === "api-key" ? "saved" : draft.credential;
  return {
    endpoint: draft.endpoint,
    ...(draft.protocol !== "chat-completions" && { protocol: draft.protocol }),
    ...(source !== defaultCredentialSource(draft.endpoint) && { credential: source }),
    ...(draft.insecureTransport && { insecureTransport: true }),
    ...fieldsOutsideTheDraft(existing),
  };
}

function fieldsOutsideTheDraft(
  existing: ConnectionConfig | undefined,
): Pick<ConnectionConfig, "models" | "enabled"> {
  return {
    ...(existing?.models !== undefined && { models: existing.models }),
    ...(existing?.enabled !== undefined && { enabled: existing.enabled }),
  };
}

async function rememberFailure(
  name: string,
  failure: { at: string; reason: string },
  deps: ConnectionsDeps,
): Promise<void> {
  if (!savedRows(deps).some((row) => row.name === name)) return;
  await recordObservation(
    name,
    { lastFailure: { at: failure.at, reason: failure.reason } },
    deps.userDir,
  );
  await deps.changed();
}

async function removeConnection(name: string, deps: ConnectionsDeps): Promise<RemovalReceipt> {
  const removed: string[] = [];
  const retained: string[] = [];
  const config = deps.config();
  if (config.connections?.[name] !== undefined) {
    await updateUserConfig((existing) => {
      const { [name]: _gone, ...rest } = existing.connections ?? {};
      return { ...existing, connections: rest };
    }, deps.userDir);
    removed.push(`connection ${name}`);
  }
  const saved = deps.credentials()[name];
  if (saved !== undefined) {
    await deleteCredential(name, deps.userDir, deps.secrets?.());
    removed.push(saved.type === "oauth" ? `sign-in for ${name}` : `saved key for ${name}`);
  }
  const envSource = envCredentialSource(name, deps);
  if (envSource !== undefined)
    retained.push(`${envSource} (environment variables are never deleted)`);
  await forgetObservation(name, deps.userDir);
  return { removed, retained };
}

function envCredentialSource(name: string, deps: ConnectionsDeps): string | undefined {
  const builtIn = builtInProvider(name);
  if (builtIn?.auth.kind === "api-key") {
    return [builtIn.auth.scopedVariable, builtIn.auth.ambientVariable].find((variable) =>
      presentIn(deps.env, variable),
    );
  }
  const source = deps.config().connections?.[name]?.credential;
  return source?.startsWith("env:") ? source.slice("env:".length) : undefined;
}

function defaultCredentialSource(endpoint: string): "none" | "saved" {
  return isLoopbackEndpoint(endpoint) ? "none" : "saved";
}

function presentIn(env: Record<string, string | undefined>, variable: string): boolean {
  const value = env[variable];
  return value !== undefined && value !== "";
}
