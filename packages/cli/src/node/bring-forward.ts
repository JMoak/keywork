import {
  type ManagedRuntime,
  newerRuntime,
  type RuntimeClient,
  RuntimeConflictError,
  type RuntimeConsumer,
  type RuntimeRegistry,
  type RuntimeRequirement,
  type RuntimeVersion,
  sameRuntime,
} from "@keywork/engine";
import { type NodeFile, nodeFileStore } from "./node-file.ts";
import type { NodePaths } from "./paths.ts";
import { copyState, putBack, requireRoomForCopy, type StateCopy } from "./state-copy.ts";

export interface ForwardSteps {
  stage(): Promise<ManagedRuntime>;
  stop(): Promise<unknown>;
  /** Selects the engine for the consumer, registers its service and starts it. */
  activate(runtime: ManagedRuntime, consumer: RuntimeConsumer): Promise<void>;
  /** Registers and starts an engine that is already selected. */
  startAgain(runtime: ManagedRuntime): Promise<void>;
  /** An ordinary installation, for when no engine stands in the way. */
  install(): Promise<unknown>;
  /** The folders where a creature or a conversation is at work this moment. */
  working(): Promise<readonly string[]>;
  consoleOpen(): boolean;
  now(): number;
  pause(ms: number): Promise<void>;
}

export interface Forward {
  readonly registry: RuntimeRegistry;
  readonly paths: NodePaths;
  readonly requirement: RuntimeRequirement;
  readonly consumer: RuntimeConsumer;
  readonly steps: ForwardSteps;
}

export type ForwardOutlook =
  | { readonly kind: "not-needed"; readonly runtime: RuntimeVersion | null }
  | {
      readonly kind: "needed";
      readonly from: RuntimeVersion;
      readonly to: RuntimeVersion;
      readonly open: readonly string[];
      readonly working: readonly string[];
      readonly serves: number;
    };

/** What bringing the engine forward would mean, so that an app can say it before it asks. */
export async function forwardOutlook(forward: Forward): Promise<ForwardOutlook> {
  const current = standingInTheWay(forward);
  if (current === undefined) {
    const runtime = forward.registry.runtime();
    return { kind: "not-needed", runtime: runtime === undefined ? null : versionOf(runtime) };
  }
  return {
    kind: "needed",
    from: versionOf(current),
    to: versionOf(forward.requirement),
    open: openProducts(forward),
    working: await forward.steps.working(),
    serves: nodeFileStore(forward.paths.nodeFile).read()?.workspaces.length ?? 0,
  };
}

/**
 * Replaces an older engine, on another contract or on the same one, in one step the keeper agreed
 * to. Nothing is stopped before the new engine is checked and stored, and the old one comes back,
 * with its state as it was, when the new one does not answer for every folder the old one answered
 * for. The state is copied for the same contract too: a newer engine may write what the older one
 * never wrote, and going back needs what was there before.
 */
export async function bringForward(forward: Forward): Promise<unknown> {
  const { registry, paths, steps, consumer } = forward;
  const old = standingInTheWay(forward);
  if (old === undefined) return steps.install();
  const open = openProducts(forward);
  if (open.length > 0) throw stillOpen(open);
  await requireRoomForCopy(paths);
  const artifact = await steps.stage();
  const answered = answering(nodeFileStore(paths.nodeFile).read());
  await steps.stop();
  const copy = await copyState(paths, `before-${artifact.version}`).catch(async (cause) => {
    await steps.startAgain(old);
    throw new Error(
      `the engine's state could not be copied, so nothing was changed and ${old.version} runs again: ${messageOf(cause)}`,
    );
  });
  const consumers = registry.consumers();
  try {
    const left = registry.leaveBehind(artifact, consumer.id);
    await steps.activate(artifact, consumer);
    await answersAgain(forward, artifact, answered);
    return {
      kind: "brought-forward",
      from: versionOf(old),
      to: versionOf(artifact),
      runtime: artifact,
      consumer: consumer.id,
      copy: copy.dir,
      copyBytes: copy.bytes,
      left: left.map(({ product, version }) => ({ product, version })),
    };
  } catch (cause) {
    throw await wentBack(forward, { old, consumers, copy, cause });
  }
}

interface Undoing {
  readonly old: ManagedRuntime;
  readonly consumers: readonly RuntimeConsumer[];
  readonly copy: StateCopy;
  readonly cause: unknown;
}

async function wentBack(forward: Forward, { old, consumers, copy, cause }: Undoing) {
  const { registry, paths, steps } = forward;
  const why = messageOf(cause);
  try {
    await steps.stop();
    await putBack(paths, copy);
    registry.reinstate(old, consumers);
    await steps.startAgain(old);
  } catch (second) {
    return new Error(
      `the newer engine did not take over (${why}), and ${old.version} could not be started again (${messageOf(second)}). Everything it had saved is whole at ${copy.dir}`,
    );
  }
  return new RuntimeConflictError(
    "went-back",
    `The newer engine did not take over, so ${old.version} runs again with everything as it was: ${why}`,
    "update-products",
  );
}

/**
 * The selected engine, when the one asked for is strictly newer. A newer engine on the same contract
 * counts as much as one on another: an installation leaves the older one running, and only this
 * takes over from it. The same version, or an older one, never does.
 */
function standingInTheWay({ registry, requirement }: Forward): ManagedRuntime | undefined {
  if (registry.pendingInstallation() !== undefined) return undefined;
  const current = registry.runtime();
  if (current === undefined || sameRuntime(current, requirement)) return undefined;
  if (current.contract === requirement.contract && !comparable(current, requirement)) {
    return undefined;
  }
  return newerRuntime(requirement.version, current.version) ? current : undefined;
}

// On the same contract an engine whose version cannot be put in order, such as one built from a
// checkout, was never in the way of the one asked for, and it stays so. On another contract such a
// version is refused, as before.
function comparable(current: ManagedRuntime, requirement: RuntimeRequirement): boolean {
  try {
    newerRuntime(requirement.version, current.version);
    return true;
  } catch {
    return false;
  }
}

function openProducts({ registry, steps }: Forward): string[] {
  const clients: readonly RuntimeClient[] = registry.clients(steps.now());
  const products = clients.map(({ product }) => product);
  return [...new Set([...products, ...(steps.consoleOpen() ? ["keywork"] : [])])];
}

function stillOpen(products: readonly string[]): RuntimeConflictError {
  return new RuntimeConflictError(
    "active-clients",
    `${products.join(" and ")} still has a window on the engine. Close it, wait half a minute and try again; nothing was changed.`,
    "close-clients",
  );
}

/** A folder the old engine had already lost does not hold the new one back. */
function answering(node: NodeFile | undefined): readonly string[] {
  if (node?.state !== "running") return [];
  return node.workspaces.flatMap(({ identity, url }) => (url === null ? [] : [identity]));
}

async function answersAgain(
  { paths, steps }: Forward,
  runtime: ManagedRuntime,
  wanted: readonly string[],
): Promise<void> {
  const until = steps.now() + answersWithinMs;
  let missing = wanted;
  while (missing.length > 0) {
    const node = nodeFileStore(paths.nodeFile).read();
    const ours = node?.version === runtime.version ? node : undefined;
    const back = new Set(answering(ours));
    missing = wanted.filter((identity) => !back.has(identity));
    if (missing.length === 0) return;
    if (ours?.state === "stopped") throw new Error(ours.stopped?.reason ?? "it stopped by itself");
    if (steps.now() > until) {
      const folders = ours?.workspaces.filter(({ identity }) => missing.includes(identity)) ?? [];
      const named = folders.map(({ cwd }) => cwd).join(", ");
      throw new Error(`it did not open ${named === "" ? "the folders it serves" : named} in time`);
    }
    await steps.pause(250);
  }
}

function versionOf({ version, contract }: RuntimeVersion): RuntimeVersion {
  return { version, contract };
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const answersWithinMs = 90_000;
