import type { BlockedAddress, CommandError } from "@keel/contracts";

import type { VaultCoreClient } from "./types.ts";

export type NewChatSendResponseKind = "ok" | "blocked" | "persisted";

/** Classifies a rejected `messageSend`: only BLOCKED takes the dedicated path. */
export function classifySendFailure(failure: unknown): "blocked" | "generic" {
  const code = (failure as Partial<CommandError> | null)?.code;
  return code === "BLOCKED" ? "blocked" : "generic";
}

/**
 * Classifies a normal `messageSend` return. `failed` with a blocked marker is
 * blocked; other failed/expired responses keep the existing persisted probe.
 */
export function classifySendResponse(
  response: { status: string; failureKind?: unknown },
): NewChatSendResponseKind {
  if (response.status === "failed" && response.failureKind === "blocked") {
    return "blocked";
  }
  if (response.status === "failed" || response.status === "expired") {
    return "persisted";
  }
  return "ok";
}

export interface NewChatBlockedCopy {
  blocked: string;
  blockedOwn: string;
}

export function blockedCopyKey(
  ownBlocked: boolean | null | undefined,
): "blocked" | "blockedOwn" {
  return ownBlocked === true ? "blockedOwn" : "blocked";
}

export function resolveBlockedCopy(input: {
  ownBlocked?: boolean | null;
  copy: NewChatBlockedCopy;
}): string {
  return input.copy[blockedCopyKey(input.ownBlocked)];
}

/** Canonical comparison is case-insensitive on already-resolved peer addresses. */
export function normalizePeerAddress(address: string): string {
  return address.trim().toLowerCase();
}

export function localBlockListOwned(
  blocks: readonly Pick<BlockedAddress, "address">[],
  canonicalPeer: string,
): boolean {
  const target = normalizePeerAddress(canonicalPeer);
  if (!target) {
    return false;
  }
  return blocks.some(
    (row) => normalizePeerAddress(row.address) === target,
  );
}

export function canUseLocalBlockList(core: {
  blockList?: unknown;
}): boolean {
  return typeof core.blockList === "function";
}

/**
 * Reads the offline local block fact. Returns true/false when readable and
 * `null` when unavailable/unknown, so the caller falls back to the generic
 * blocked copy without treating failure as "not blocked".
 */
export async function readOwnBlockedLocal(input: {
  core: Pick<VaultCoreClient, "blockList">;
  canonicalPeer: string;
}): Promise<boolean | null> {
  if (!canUseLocalBlockList(input.core)) {
    return null;
  }
  try {
    const list = await input.core.blockList({ localOnly: true });
    return localBlockListOwned(list.blocks, input.canonicalPeer);
  } catch {
    return null;
  }
}
