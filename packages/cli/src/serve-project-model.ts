import { CreatureProjectError, type ModelReference, resolvePolicy } from "@keywork/engine";
import { toError } from "@keywork/shared";
import type { CreatureModelOptions } from "./serve-models.ts";

export function projectModelCheck(
  options: Pick<CreatureModelOptions, "inference" | "policy" | "registrations" | "ask">,
): (reference: string) => Promise<ModelReference> {
  return async (reference) => {
    const bound = options.inference?.bind(reference);
    if (bound === undefined) throw unusable("this project's server has no model registry");
    if (!bound.ok) throw unusable(bound.failure.message);
    const { binding } = bound;
    await options.ask?.(binding).catch((cause: unknown) => {
      throw unusable(toError(cause).message);
    });
    const resolved = resolvePolicy(
      { modelClass: "strong", levels: { creature: { strong: binding.reference } } },
      { registrations: options.registrations?.() ?? [binding.registration], ...options.policy },
    );
    if (!resolved.ok) throw unusable(resolved.failure.message);
    return binding.reference;
  };
}

function unusable(words: string): CreatureProjectError {
  return new CreatureProjectError("unusable-model", words);
}
