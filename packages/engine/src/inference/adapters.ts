import { withDeclaredCapabilities } from "../capabilities.ts";
import {
  type LocalServerDirectory,
  localServerProvider,
} from "../models/adapters/inference-hook.ts";
import { providerSilenceLimits, watchedFetch } from "../models/health/timeouts.ts";
import { localityOf } from "../models/policy/locality.ts";
import { outsideProviderFor } from "../outside/provider.ts";
import type { Provider } from "../provider.ts";
import { AnthropicProvider } from "../providers/anthropic.ts";
import { BedrockProvider } from "../providers/bedrock/bedrock.ts";
import type { AwsCredentials } from "../providers/bedrock/sigv4.ts";
import { OpenAiCompatibleProvider } from "../providers/openai.ts";
import { OpenAiResponsesProvider } from "../providers/openai-responses.ts";
import { RetryingProvider } from "../providers/retry.ts";
import { type AuthHeaders, bearerHeaders, type FetchLike } from "../providers/transport.ts";
import { formatReference } from "./references.ts";
import type { CredentialHandle, InferenceBinding, ModelReference } from "./types.ts";

export type CredentialMaterial =
  | { kind: "api-key"; key: string }
  | { kind: "bearer"; headers: AuthHeaders }
  | { kind: "aws-sigv4"; credentials: AwsCredentials };

export interface CredentialVault {
  material(handle: CredentialHandle): CredentialMaterial | undefined;
}

export interface AdapterOptions {
  vault: CredentialVault;
  fetchFn?: FetchLike | undefined;
  localServers?: LocalServerDirectory | undefined;
}

export class CredentialMaterialError extends Error {
  constructor(
    readonly reference: ModelReference,
    message: string,
  ) {
    super(`${formatReference(reference)}: ${message}`);
    this.name = "CredentialMaterialError";
  }
}

export function providerFor(binding: InferenceBinding, options: AdapterOptions): Provider {
  if (binding.protocol === "outside") {
    return outsideProviderFor(binding.registration, binding.reference);
  }
  const material = materialFor(binding, options.vault);
  const transport =
    localTransportFor(binding, material, options) ??
    transportFor(binding, material, options.fetchFn);
  return withDeclaredCapabilities(new RetryingProvider(transport), binding.capabilities);
}

export function modelReferenceOf(provider: Provider): string | undefined {
  if (provider.modelId === undefined) return undefined;
  return formatReference({ provider: provider.name, model: provider.modelId });
}

function materialFor(
  binding: InferenceBinding,
  vault: CredentialVault,
): CredentialMaterial | undefined {
  if (binding.credential === undefined) return undefined;
  const material = vault.material(binding.credential);
  if (material === undefined) {
    throw new CredentialMaterialError(
      binding.reference,
      `credential "${binding.credential.label}" is no longer available`,
    );
  }
  return material;
}

function localTransportFor(
  binding: InferenceBinding,
  material: CredentialMaterial | undefined,
  options: AdapterOptions,
): Provider | undefined {
  if (options.localServers === undefined || binding.protocol !== "chat-completions") {
    return undefined;
  }
  return localServerProvider(binding, {
    directory: options.localServers,
    authHeaders: httpAuthHeaders(binding, material),
    fetchFn: options.fetchFn,
  });
}

function transportFor(
  binding: InferenceBinding,
  material: CredentialMaterial | undefined,
  fetchFn: FetchLike | undefined,
): Provider {
  const { registration, reference } = binding;
  const headers = registration.decorations?.headers;
  const body = registration.decorations?.body;
  const watched = watchedFetch(fetchFn ?? fetch, providerSilenceLimits, {
    server: registration.name,
    model: reference.model,
    locality: localityOf(registration.endpoint),
  });
  switch (binding.protocol) {
    case "chat-completions":
      return new OpenAiCompatibleProvider({
        name: registration.name,
        baseUrl: registration.endpoint,
        model: reference.model,
        authHeaders: httpAuthHeaders(binding, material),
        ...(headers !== undefined && { extraHeaders: headers }),
        ...(body !== undefined && { extraBody: body }),
        fetchFn: watched,
      });
    case "responses":
      return new OpenAiResponsesProvider({
        name: registration.name,
        baseUrl: registration.endpoint,
        model: reference.model,
        authHeaders: httpAuthHeaders(binding, material),
        ...(headers !== undefined && { extraHeaders: headers }),
        fetchFn: watched,
      });
    case "anthropic-messages":
      return new AnthropicProvider({
        name: registration.name,
        baseUrl: registration.endpoint,
        model: reference.model,
        apiKey: anthropicApiKey(binding, material),
        ...(headers !== undefined && { extraHeaders: headers }),
        ...(body !== undefined && { extraBody: body }),
        fetchFn: watched,
      });
    case "bedrock-converse":
      return new BedrockProvider({
        region: registration.endpoint,
        model: reference.model,
        credentials: awsCredentials(binding, material),
        fetchFn: watched,
      });
    case "outside":
      return outsideProviderFor(registration, reference);
  }
}

function httpAuthHeaders(
  binding: InferenceBinding,
  material: CredentialMaterial | undefined,
): AuthHeaders {
  if (material === undefined) return bearerHeaders(undefined);
  switch (material.kind) {
    case "api-key":
      return bearerHeaders(material.key);
    case "bearer":
      return material.headers;
    case "aws-sigv4":
      throw new CredentialMaterialError(
        binding.reference,
        `${binding.protocol} cannot authenticate with AWS SigV4 credentials`,
      );
  }
}

function anthropicApiKey(
  binding: InferenceBinding,
  material: CredentialMaterial | undefined,
): string | undefined {
  if (material === undefined) return undefined;
  if (material.kind === "api-key") return material.key;
  throw new CredentialMaterialError(
    binding.reference,
    "anthropic-messages authenticates with an API key and nothing else",
  );
}

function awsCredentials(
  binding: InferenceBinding,
  material: CredentialMaterial | undefined,
): AwsCredentials {
  if (material?.kind !== "aws-sigv4") {
    throw new CredentialMaterialError(
      binding.reference,
      "bedrock-converse needs AWS SigV4 credentials",
    );
  }
  return material.credentials;
}
