import type { Message } from "@keel/contracts";

import type { EnvelopeMeta, RevealedBody } from "./types.ts";

export interface MessageVisibilityInput {
  autoDecrypt: boolean;
  sealed?: boolean;
  cached?: RevealedBody | null;
  undecodable?: boolean;
  system?: boolean;
  meta?: EnvelopeMeta;
  /** Plaintext content from an unsealed message (auto-decrypt on path). */
  plainBody?: RevealedBody;
}

export type MessageVisibility =
  | {
      mode: "system";
      reason: "undecodable" | "system";
      body: undefined;
      envelope: undefined;
    }
  | {
      mode: "plain";
      source: "auto" | "cache";
      body: RevealedBody | undefined;
      envelope: undefined;
    }
  | {
      mode: "envelope";
      source: "sealed" | "closed";
      body: undefined;
      envelope: EnvelopeMeta | undefined;
    };

export type EnvelopeFieldSource = Pick<
  Message,
  "id" | "direction" | "sentAt" | "status" | "clientId"
>;

export function envelopeMetaFromMessage(message: EnvelopeFieldSource): EnvelopeMeta {
  return {
    id: message.id,
    direction: message.direction,
    sentAt: message.sentAt,
    status: message.status,
    ...(message.clientId !== undefined ? { clientId: message.clientId } : {}),
  };
}

/**
 * Pure visibility decision:
 * system/undecodable > autoDecrypt on (plain) > cached plain > envelope.
 * The envelope never carries content or media type.
 */
export function resolveMessageVisibility(
  input: MessageVisibilityInput,
): MessageVisibility {
  if (input.system || input.undecodable) {
    return {
      mode: "system",
      reason: input.undecodable ? "undecodable" : "system",
      body: undefined,
      envelope: undefined,
    };
  }
  if (input.autoDecrypt) {
    // Auto-decrypt on is the existing flow: cache is neither read nor
    // written; the row itself carries plaintext.
    return {
      mode: "plain",
      source: "auto",
      body: input.plainBody,
      envelope: undefined,
    };
  }
  if (input.cached) {
    return {
      mode: "plain",
      source: "cache",
      body: input.cached,
      envelope: undefined,
    };
  }
  return {
    mode: "envelope",
    source: input.sealed ? "sealed" : "closed",
    body: undefined,
    envelope: input.meta,
  };
}
