import type { UiEventName, UiEventPayloads } from "./events.ts";
import type { PushState } from "./push.ts";
import type { VaultStatus } from "./vault.ts";

export interface CoreInitRequest {
  locale: string;
  appVersion: string;
}

export interface CoreInitResponse {
  contractVersion: number;
  vault: VaultStatus;
  push: PushState;
}

/**
 * IPC surface owned by the Rust core.
 *
 * PlatformAdapter describes OS capabilities; command invocation and UI events
 * belong here. Event payloads never contain keys, mnemonics, or push tokens.
 */
export interface CoreClient {
  /** Subscribes to a core UI event. Returns an unsubscribe function. */
  subscribeUiEvent<K extends UiEventName>(
    name: K,
    handler: (payload: UiEventPayloads[K]) => void,
  ): () => void;
}
