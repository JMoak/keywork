/**
 * The agent programs a keeper may already have, by the name their models are chosen under.
 * Known whether or not the program is on this machine, so `codex/<id>` is never taken for a model of
 * that name on some other provider.
 */
export const outsideAgentLabels = { codex: "Codex", claude: "Claude" } as const;

export function outsideAgentLabel(provider: string): string | undefined {
  return Object.hasOwn(outsideAgentLabels, provider)
    ? outsideAgentLabels[provider as keyof typeof outsideAgentLabels]
    : undefined;
}
