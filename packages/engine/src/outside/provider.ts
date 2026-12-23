import type { ModelCapabilities } from "../capabilities.ts";
import { formatReference } from "../inference/references.ts";
import type {
  ModelReference,
  ProviderRegistration,
  ResolutionFailure,
} from "../inference/types.ts";
import { flushPromptBetweenTurns } from "../memory/flush.ts";
import { messageText } from "../messages.ts";
import type { Provider, ProviderRequest, TurnDelta } from "../provider.ts";
import type { OutsideModel } from "./types.ts";

export class OutsideProvider implements Provider {
  readonly capabilities = outsideCapabilities;

  constructor(
    readonly name: string,
    readonly modelId: string,
    readonly label: string,
  ) {}

  stream(_request: ProviderRequest): AsyncIterable<TurnDelta> {
    throw new Error(
      `${worksByItself(this.label)}, so it cannot be used for this; choose another model`,
    );
  }
}

export class AskedAsideProvider extends OutsideProvider {
  constructor(
    { name, modelId, label }: OutsideProvider,
    private readonly ask: (text: string) => Promise<string>,
  ) {
    super(name, modelId, label);
  }

  override async *stream({ messages }: ProviderRequest): AsyncIterable<TurnDelta> {
    const question = messages.at(-1);
    if (question === undefined) return;
    const text = await this.ask(flushPromptBetweenTurns(messageText(question)));
    yield { type: "text", text };
  }
}

export function isOutsideProvider(provider: Provider): provider is OutsideProvider {
  return provider instanceof OutsideProvider;
}

export function outsideProviderFor(
  registration: ProviderRegistration,
  { model }: ModelReference,
): OutsideProvider {
  return new OutsideProvider(registration.name, model, registration.label ?? registration.name);
}

export interface RegisteredAgent {
  readonly id: string;
  readonly label: string;
  readonly program: string;
  models(): readonly OutsideModel[];
}

export function outsideRegistration(agent: RegisteredAgent): ProviderRegistration {
  return {
    name: agent.id,
    label: agent.label,
    protocol: "outside",
    endpoint: agent.program,
    credential: { kind: "none" },
    get models() {
      return agent.models().map(({ id, label }) => ({ id, label, origin: "reported" as const }));
    },
    openCatalog: true,
    enabled: true,
    capabilityDeclarations: { "*": outsideCapabilities },
  };
}

export function isOutsideRegistration({
  protocol,
}: Pick<ProviderRegistration, "protocol">): boolean {
  return protocol === "outside";
}

export function outsideRefusal(
  registration: Pick<ProviderRegistration, "name" | "label">,
  reference: ModelReference,
  because: string,
): ResolutionFailure {
  return {
    code: "missing-capability",
    reference: formatReference(reference),
    model: reference.model,
    capability: outsideAgentCapability,
    message: outsideCannot(registration.label ?? registration.name, because),
  };
}

export const outsideAgentCapability = "outside-agent";

export function outsideCannot(label: string, because: string): string {
  return `${worksByItself(label)}, ${because}`;
}

const outsideCapabilities: ModelCapabilities = { input: ["text", "image"], toolCalls: true };

function worksByItself(label: string): string {
  return `${label} does its work through its own program`;
}
