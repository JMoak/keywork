import type { Permit } from "../agent.ts";
import type { OutsideRequest } from "./dialect.ts";
import { type Fields, fieldsOf, listIn, textIn } from "./fields.ts";
import type { AskChoice } from "./types.ts";

/** An answer Codex takes, with exactly what it is sent when the keeper picks it. */
export interface CodexAnswer extends AskChoice {
  readonly sends: unknown;
}

export function commandAnswers(params: Fields): CodexAnswer[] {
  return (
    offeredIn(params) ?? [
      allow,
      { ...allowForSession, note: "Codex does not ask about this command again in this session." },
      ...likeThis(params.proposedExecpolicyAmendment),
      ...listIn(params, "proposedNetworkPolicyAmendments").flatMap(hostRule),
      decline,
      stop,
    ]
  );
}

export function changeAnswers(params: Fields): CodexAnswer[] {
  const note = "Codex does not ask about these files again in this session.";
  return offeredIn(params) ?? [allow, { ...allowForSession, note }, decline, stop];
}

export function accessAnswers(): CodexAnswer[] {
  return [
    { id: "turn", label: "Allow for this turn", verdict: "granted", sends: "turn" },
    { id: "session", label: "Allow for this session", verdict: "granted", sends: "session" },
    decline,
  ];
}

export function requestOf(params: Fields, answers: readonly CodexAnswer[]): OutsideRequest {
  const reason = textIn(params, "reason");
  return {
    ...(reason !== undefined && reason !== "" && { reason }),
    choices: answers.map(({ sends: _sends, ...choice }) => choice),
  };
}

export function decisionFor(permit: Permit, answers: readonly CodexAnswer[]): unknown {
  const picked = answers.find(({ id }) => id === permit.choice);
  if (picked !== undefined) return picked.sends;
  if (permit.allowed) return allow.sends;
  return permit.endsRun === true ? stop.sends : decline.sends;
}

const allow: CodexAnswer = { id: "accept", label: "Allow", verdict: "granted", sends: "accept" };

const allowForSession: CodexAnswer = {
  id: "acceptForSession",
  label: "Allow for this session",
  verdict: "granted",
  sends: "acceptForSession",
};

const decline: CodexAnswer = {
  id: "decline",
  label: "Decline",
  note: "Codex goes on without it.",
  verdict: "denied",
  sends: "decline",
};

const stop: CodexAnswer = {
  id: "cancel",
  label: "Stop",
  note: "Declines it and ends this turn.",
  verdict: "denied",
  sends: "cancel",
};

const plainAnswers = [allow, allowForSession, decline, stop];

/** Codex names the answers it takes for one request. `decline` always works, so it is never missing. */
function offeredIn({ availableDecisions }: Fields): CodexAnswer[] | undefined {
  if (!Array.isArray(availableDecisions)) return undefined;
  const offered = availableDecisions.flatMap(answerFor);
  if (offered.some(({ id }) => id === decline.id)) return offered;
  const firstRefusal = offered.findIndex(({ verdict }) => verdict === "denied");
  const at = firstRefusal < 0 ? offered.length : firstRefusal;
  return [...offered.slice(0, at), decline, ...offered.slice(at)];
}

function answerFor(decision: unknown): CodexAnswer[] {
  if (typeof decision === "string") return plainAnswers.filter(({ id }) => id === decision);
  const { acceptWithExecpolicyAmendment, applyNetworkPolicyAmendment } = fieldsOf(decision);
  return [
    ...likeThis(fieldsOf(acceptWithExecpolicyAmendment).execpolicy_amendment),
    ...hostRule(fieldsOf(applyNetworkPolicyAmendment).network_policy_amendment),
  ];
}

function likeThis(amendment: unknown): CodexAnswer[] {
  if (!Array.isArray(amendment) || amendment.length === 0) return [];
  return [
    {
      id: "acceptWithExecpolicyAmendment",
      label: "Allow commands like this",
      note: `Codex does not ask again about commands that start with: ${amendment.join(" ")}`,
      verdict: "granted",
      sends: { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } },
    },
  ];
}

function hostRule(amendment: unknown): CodexAnswer[] {
  const { host, action } = fieldsOf(amendment);
  if (typeof host !== "string" || (action !== "allow" && action !== "deny")) return [];
  const allows = action === "allow";
  return [
    {
      id: `applyNetworkPolicyAmendment.${action}.${host}`,
      label: allows ? `Allow ${host}` : `Never allow ${host}`,
      note: allows
        ? `Codex does not ask about ${host} again.`
        : `Codex keeps ${host} closed and does not ask again.`,
      verdict: allows ? "granted" : "denied",
      sends: { applyNetworkPolicyAmendment: { network_policy_amendment: amendment } },
    },
  ];
}
