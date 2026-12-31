import type {
  MessageAttachment,
  MessageDirection,
  MessageKind,
  MessageStatus,
} from "@keel/contracts";

/** Decrypted render inputs for one message; never media bytes or keys. */
export interface RevealedBody {
  kind: MessageKind;
  text?: string;
  attachments?: MessageAttachment[];
  replyTo?: string;
}

/** Minimal fields an envelope may expose; never content or media type. */
export interface EnvelopeMeta {
  id: string;
  direction: MessageDirection;
  sentAt: number;
  status: MessageStatus;
  clientId?: string;
}

export type RevealPhase = "idle" | "busy" | "error" | "unavailable";

export type RevealOutcome =
  | { status: "ok"; body: RevealedBody }
  | { status: "unavailable" }
  | { status: "retryable" }
  | { status: "discard" };

export interface MessageContentFields {
  kind?: MessageKind;
  text?: string | null;
  attachments?: MessageAttachment[];
  replyTo?: string;
}

/** Build the minimum body Contract shape from a plaintext Message row. */
export function revealedBodyFromFields(
  fields: MessageContentFields,
): RevealedBody {
  return {
    kind: fields.kind ?? "text",
    ...(fields.text !== undefined && fields.text !== null
      ? { text: fields.text }
      : {}),
    ...(fields.attachments !== undefined
      ? { attachments: fields.attachments }
      : {}),
    ...(fields.replyTo !== undefined && fields.replyTo !== null
      ? { replyTo: fields.replyTo }
      : {}),
  };
}
