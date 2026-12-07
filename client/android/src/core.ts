import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  CoreClient,
  CoreInitRequest,
  CoreInitResponse,
  PushState,
  UiEventName,
  UiEventPayloads,
  VaultLockReason,
  VaultStatus,
} from "@keel/contracts";

/**
 * The Rust core surface exposed by the Android shell.
 *
 * Command arguments mirror the frozen v2 request DTOs; the Rust side owns
 * validation and returns `CommandError` payloads on rejection.
 */
export interface AndroidCoreClient extends CoreClient {
  coreInit(request: CoreInitRequest): Promise<CoreInitResponse>;
  vaultStatus(): Promise<VaultStatus>;
  vaultUnlock(password: string): Promise<VaultStatus>;
  vaultLock(reason: VaultLockReason): Promise<VaultStatus>;
  pushStatus(): Promise<PushState>;
  pushSetEnabled(enabled: boolean): Promise<PushState>;
}

export function createAndroidCoreClient(): AndroidCoreClient {
  return {
    subscribeUiEvent<K extends UiEventName>(
      name: K,
      handler: (payload: UiEventPayloads[K]) => void,
    ): () => void {
      let active = true;
      let unlisten: UnlistenFn | null = null;

      void listen<UiEventPayloads[K]>(name, (event) => {
        if (active) {
          handler(event.payload);
        }
      }).then((stop) => {
        if (active) {
          unlisten = stop;
        } else {
          stop();
        }
      });

      return () => {
        active = false;
        unlisten?.();
        unlisten = null;
      };
    },

    coreInit(request) {
      return invoke<CoreInitResponse>("core_init", {
        locale: request.locale,
        appVersion: request.appVersion,
      });
    },

    vaultStatus() {
      return invoke<VaultStatus>("vault_status");
    },

    vaultUnlock(password) {
      return invoke<VaultStatus>("vault_unlock", { password });
    },

    vaultLock(reason) {
      return invoke<VaultStatus>("vault_lock", { reason });
    },

    pushStatus() {
      return invoke<PushState>("push_status");
    },

    pushSetEnabled(enabled) {
      return invoke<PushState>("push_set_enabled", { enabled });
    },
  };
}
