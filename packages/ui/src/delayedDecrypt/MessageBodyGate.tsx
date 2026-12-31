import {
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type {
  MessageAttachment,
  MessageDirection,
  MessageKind,
  MessageStatus,
} from "@keel/contracts";

import type { Strings } from "../i18n.ts";
import type { VaultCoreClient } from "../types.ts";
import { createGateRevealController } from "./gateController.ts";
import { MessageEnvelope } from "./MessageEnvelope.tsx";
import { plaintextCache, type PlaintextCache } from "./plaintextCache.ts";
import {
  disconnectedAutoDecryptSetting,
  getAutoDecryptSetting,
  type AutoDecryptSettingController,
} from "./setting.ts";
import type { RevealedBody, RevealPhase } from "./types.ts";
import { revealedBodyFromFields } from "./types.ts";
import {
  envelopeMetaFromMessage,
  resolveMessageVisibility,
  type MessageVisibility,
} from "./visibility.ts";

export interface GateMessage {
  id: string;
  direction: MessageDirection;
  status: MessageStatus;
  sentAt: number;
  sealed?: boolean;
  undecodable?: boolean;
  clientId?: string;
  kind?: MessageKind;
  text?: string;
  attachments?: MessageAttachment[];
  replyTo?: string;
}

export interface MessageBodyGateProps {
  /** Address of the conversation this row belongs to. */
  address: string;
  message: GateMessage;
  core: Pick<VaultCoreClient, "messageReveal">;
  t: Strings;
  /** Optional injected controller/cache for tests or request cards. */
  setting?: AutoDecryptSettingController;
  cache?: PlaintextCache;
  /** System/placeholder rows always bypass the envelope. */
  system?: boolean;
  compact?: boolean;
  children: ReactNode | ((body: RevealedBody | undefined) => ReactNode);
  onRevealed?: () => void;
}

export interface GateResetInput {
  previousMode: MessageVisibility["mode"];
  mode: MessageVisibility["mode"];
  phase: RevealPhase;
  epochChanged: boolean;
}

/**
 * Decide when a cached/flight reveal state must be dropped: any cache clear
 * (epoch change), returning from a plain/system row to the envelope (eviction
 * or toggle), or a non-envelope row that still carries a non-idle phase.
 * Envelope→plain (`idle`) keeps the success announcement for the live region.
 */
export function shouldResetGateReveal(input: GateResetInput): boolean {
  if (input.epochChanged) {
    return true;
  }
  if (input.previousMode !== "envelope" && input.mode === "envelope") {
    return true;
  }
  return input.mode !== "envelope" && input.phase !== "idle";
}

/**
 * Single decision point for message bodies inside a conversation.
 *
 * It renders the existing body when the setting is loaded and auto-decrypt is
 * on, a cached reveal is present, or the row is a system/undecodable notice.
 * Otherwise it renders the neutral envelope and reveals one message on
 * demand. Revealed bodies live only in the cache; component state stores only
 * the phase and live announcement, never plaintext.
 */
export function MessageBodyGate({
  address,
  message,
  core,
  t,
  setting,
  cache = plaintextCache,
  system = false,
  compact = false,
  children,
  onRevealed,
}: MessageBodyGateProps) {
  const activeSetting = setting ?? getAutoDecryptSetting() ?? disconnectedAutoDecryptSetting;
  const settingState = useSyncExternalStore(
    (listener) => activeSetting.subscribe(listener),
    () => activeSetting.getState(),
    () => activeSetting.getState(),
  );
  useSyncExternalStore(
    (listener) => cache.subscribe(listener),
    () => cache.version,
    () => cache.version,
  );

  // Keep the latest callback without rebuilding the controller (and losing
  // its busy/live state) when a parent passes a fresh inline callback.
  const onRevealedRef = useRef(onRevealed);
  onRevealedRef.current = onRevealed;

  const controller = useMemo(
    () =>
      createGateRevealController({
        address,
        messageId: message.id,
        clientId: message.clientId,
        core,
        cache,
        t,
        onRevealed: () => {
          onRevealedRef.current?.();
        },
      }),
    [address, message.id, message.clientId, core, cache, t],
  );
  const revealState = useSyncExternalStore(
    (listener) => controller.subscribe(listener),
    () => controller.getState(),
    () => controller.getState(),
  );

  const autoDecrypt =
    settingState.loaded && settingState.enabled && !settingState.readFailed;
  const cached = autoDecrypt
    ? undefined
    : cache.peek(address, message.id, message.clientId);
  const meta = envelopeMetaFromMessage(message);
  const plainBody = revealedBodyFromFields(message);
  const visibility = resolveMessageVisibility({
    autoDecrypt,
    sealed: message.sealed,
    cached,
    undecodable: message.undecodable,
    system,
    meta,
    plainBody,
  });
  const cacheBacked =
    visibility.mode === "plain" && visibility.source === "cache";
  const cacheEpoch = cache.epoch;
  const previousCacheEpochRef = useRef(cacheEpoch);
  const previousModeRef = useRef(visibility.mode);

  useEffect(() => {
    controller.reset();
  }, [address, message.id, autoDecrypt, controller]);

  useEffect(() => {
    const epochChanged = previousCacheEpochRef.current !== cacheEpoch;
    const previousMode = previousModeRef.current;
    previousCacheEpochRef.current = cacheEpoch;
    previousModeRef.current = visibility.mode;
    if (
      shouldResetGateReveal({
        previousMode,
        mode: visibility.mode,
        phase: revealState.phase,
        epochChanged,
      })
    ) {
      controller.reset();
    }
  }, [cacheEpoch, visibility.mode, revealState.phase, controller]);

  useEffect(() => {
    if (cacheBacked) {
      cache.touch(address, message.id, message.clientId);
    }
  }, [
    address,
    message.id,
    message.clientId,
    cache,
    cacheBacked,
  ]);

  const live = (
    <span className="sr-only" role="status" aria-live="polite">
      {revealState.announcement}
    </span>
  );

  if (visibility.mode === "envelope") {
    return (
      <>
        <MessageEnvelope
          direction={message.direction}
          state={revealState.phase}
          compact={compact}
          t={t}
          onReveal={() => {
            void controller.reveal();
          }}
        />
        {live}
      </>
    );
  }

  const content =
    typeof children === "function"
      ? children(visibility.mode === "plain" ? visibility.body : undefined)
      : children;
  return (
    <>
      {content}
      {live}
    </>
  );
}
