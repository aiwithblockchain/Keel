// Development-only verification harness, served by the Vite dev server at
// /harness.html. It is not a build input, so production bundles and the APK
// contain only the product entry (index.html → product.tsx).

import type { CommandError, CoreInitResponse, PushState, VaultStatus } from "@keel/contracts";

import { createAndroidCoreClient } from "./core";
import "./styles.css";

const core = createAndroidCoreClient();

const app = document.querySelector<HTMLDivElement>("#app");

if (app) {
  app.innerHTML = `
    <main class="keel">
      <header class="keel-header">
        <strong>Keel harness</strong>
        <span id="contract">Android shell</span>
      </header>

      <section class="keel-panel">
        <h2>Vault</h2>
        <dl id="vault">
          <dt>State</dt><dd id="vault-state">loading</dd>
          <dt>Biometric</dt><dd id="vault-biometric">-</dd>
          <dt>Strong biometric</dt><dd id="vault-strong">-</dd>
          <dt>Duress</dt><dd id="vault-duress">-</dd>
        </dl>
        <div class="keel-row">
          <input id="password" type="password" autocomplete="current-password" placeholder="Password" />
          <button id="unlock" type="button">Unlock</button>
          <button id="lock" type="button">Lock</button>
        </div>

        <h3>Create</h3>
        <div class="keel-row">
          <button id="preview" type="button">Preview mnemonic</button>
          <button id="cancel-preview" type="button">Cancel preview</button>
        </div>
        <ol id="preview-words" class="keel-words"></ol>
        <div class="keel-row">
          <input id="confirm-index-0" type="number" min="0" placeholder="Index" />
          <input id="confirm-word-0" type="text" placeholder="Word" />
        </div>
        <div class="keel-row">
          <input id="confirm-index-1" type="number" min="0" placeholder="Index" />
          <input id="confirm-word-1" type="text" placeholder="Word" />
        </div>
        <div class="keel-row">
          <input id="confirm-index-2" type="number" min="0" placeholder="Index" />
          <input id="confirm-word-2" type="text" placeholder="Word" />
        </div>
        <button id="commit" type="button">Create vault</button>

        <h3>Import</h3>
        <textarea id="import-words" placeholder="12–24 words" rows="3"></textarea>
        <button id="import" type="button">Import vault</button>
        <p id="address" class="keel-address"></p>
      </section>

      <section class="keel-panel">
        <h2>Push</h2>
        <p id="push">-</p>
        <div class="keel-row">
          <button id="push-on" type="button">Enable push</button>
          <button id="push-off" type="button">Disable push</button>
        </div>
      </section>

      <section class="keel-panel">
        <h2>UI events</h2>
        <ol id="events"></ol>
      </section>

      <p id="error" class="keel-error" role="alert"></p>
    </main>
  `;
}

const contractEl = document.querySelector<HTMLElement>("#contract");
const stateEl = document.querySelector<HTMLElement>("#vault-state");
const biometricEl = document.querySelector<HTMLElement>("#vault-biometric");
const strongEl = document.querySelector<HTMLElement>("#vault-strong");
const duressEl = document.querySelector<HTMLElement>("#vault-duress");
const passwordEl = document.querySelector<HTMLInputElement>("#password");
const unlockEl = document.querySelector<HTMLButtonElement>("#unlock");
const lockEl = document.querySelector<HTMLButtonElement>("#lock");
const pushEl = document.querySelector<HTMLElement>("#push");
const pushOnEl = document.querySelector<HTMLButtonElement>("#push-on");
const pushOffEl = document.querySelector<HTMLButtonElement>("#push-off");
const eventsEl = document.querySelector<HTMLOListElement>("#events");
const errorEl = document.querySelector<HTMLElement>("#error");
const previewEl = document.querySelector<HTMLButtonElement>("#preview");
const cancelPreviewEl = document.querySelector<HTMLButtonElement>("#cancel-preview");
const previewWordsEl = document.querySelector<HTMLOListElement>("#preview-words");
const commitEl = document.querySelector<HTMLButtonElement>("#commit");
const importEl = document.querySelector<HTMLButtonElement>("#import");
const importWordsEl = document.querySelector<HTMLTextAreaElement>("#import-words");
const addressEl = document.querySelector<HTMLElement>("#address");

let previewWords: string[] = [];

function renderVault(status: VaultStatus) {
  if (stateEl) stateEl.textContent = status.state;
  if (biometricEl) biometricEl.textContent = status.biometric;
  if (strongEl) strongEl.textContent = String(status.strongBiometric);
  if (duressEl) duressEl.textContent = String(status.duressEnabled);
  if (unlockEl) unlockEl.disabled = status.state !== "locked";
  if (lockEl) lockEl.disabled = status.state !== "unlocked";
}

function renderPush(push: PushState) {
  if (pushEl) {
    pushEl.textContent = `enabled=${push.enabled} permission=${push.permission} token=${push.tokenAvailable}`;
  }
}

function renderInit(response: CoreInitResponse) {
  if (contractEl) contractEl.textContent = `contract v${response.contractVersion} · android`;
  renderVault(response.vault);
  renderPush(response.push);
}

function describeError(error: unknown): string {
  const candidate = error as Partial<CommandError> | null;
  if (candidate && typeof candidate === "object" && typeof candidate.code === "string") {
    return candidate.message ? `${candidate.code}: ${candidate.message}` : candidate.code;
  }
  return String(error);
}

function showError(error: unknown) {
  if (errorEl) errorEl.textContent = describeError(error);
}

function clearError() {
  if (errorEl) errorEl.textContent = "";
}

function renderPreview(words: string[]) {
  previewWords = words;
  if (!previewWordsEl) return;
  previewWordsEl.replaceChildren(
    ...words.map((word, index) => {
      const item = document.createElement("li");
      item.textContent = `${index}: ${word}`;
      return item;
    }),
  );
}

function clearPreview() {
  previewWords = [];
  previewWordsEl?.replaceChildren();
}

function clearCreateInputs() {
  if (passwordEl) passwordEl.value = "";
  for (let slot = 0; slot < 3; slot += 1) {
    const indexEl = document.querySelector<HTMLInputElement>(`#confirm-index-${slot}`);
    const wordEl = document.querySelector<HTMLInputElement>(`#confirm-word-${slot}`);
    if (indexEl) indexEl.value = "";
    if (wordEl) wordEl.value = "";
  }
  if (importWordsEl) importWordsEl.value = "";
}

function showAddress(response: { address: string }) {
  if (addressEl) addressEl.textContent = response.address;
}

function clearDomSecrets() {
  clearPreview();
  clearCreateInputs();
}

function logEvent(name: string, payload: unknown) {
  if (!eventsEl) return;
  const item = document.createElement("li");
  const payloadText = JSON.stringify(payload);
  item.textContent = `${new Date().toLocaleTimeString()} ${name} ${payloadText}`;
  eventsEl.prepend(item);
  while (eventsEl.children.length > 20) {
    eventsEl.lastElementChild?.remove();
  }
}

async function refreshStatus() {
  try {
    renderVault(await core.vaultStatus());
  } catch (error) {
    showError(error);
  }
}

for (const name of ["push-wake", "bio-invalidated", "app-locked", "soft-locked"] as const) {
  core.subscribeUiEvent(name, (payload) => {
    if (name === "app-locked") {
      clearDomSecrets();
    }
    logEvent(name, payload);
    void refreshStatus();
  });
}

window.addEventListener("blur", clearDomSecrets);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    clearDomSecrets();
  }
});

unlockEl?.addEventListener("click", () => {
  const password = passwordEl?.value ?? "";
  if (!password) {
    return;
  }
  clearError();
  unlockEl.disabled = true;
  void core
    .vaultUnlock(password)
    .then((status) => {
      if (passwordEl) passwordEl.value = "";
      renderVault(status);
    })
    .catch((error) => {
      if (passwordEl) passwordEl.value = "";
      showError(error);
      void refreshStatus();
    })
    .finally(() => {
      unlockEl.disabled = false;
    });
});

lockEl?.addEventListener("click", () => {
  clearError();
  void core
    .vaultLock("manual")
    .then(renderVault)
    .catch(showError);
});

previewEl?.addEventListener("click", () => {
  clearError();
  void core
    .vaultPreviewMnemonic()
    .then((response) => renderPreview(response.words))
    .catch(showError);
});

cancelPreviewEl?.addEventListener("click", () => {
  clearError();
  void core
    .vaultCancelPreview()
    .then(clearPreview)
    .catch(showError);
});

commitEl?.addEventListener("click", () => {
  clearError();
  if (previewWords.length === 0) {
    showError("INVALID_INPUT");
    return;
  }
  const confirm: { index: number; word: string }[] = [];
  for (let slot = 0; slot < 3; slot += 1) {
    const indexEl = document.querySelector<HTMLInputElement>(`#confirm-index-${slot}`);
    const wordEl = document.querySelector<HTMLInputElement>(`#confirm-word-${slot}`);
    const rawIndex = (indexEl?.value ?? "").trim();
    const index = Number(rawIndex);
    if (rawIndex === "" || !Number.isInteger(index) || index < 0 || index > 11) {
      showError("INVALID_INPUT");
      return;
    }
    confirm.push({ index, word: wordEl?.value ?? "" });
  }
  if (commitEl) commitEl.disabled = true;
  void core
    .vaultCommit({ password: passwordEl?.value ?? "", confirm })
    .then(async (response) => {
      clearCreateInputs();
      clearPreview();
      showAddress(response);
      await refreshStatus();
    })
    .catch((error) => {
      clearCreateInputs();
      showError(error);
    })
    .finally(() => {
      if (commitEl) commitEl.disabled = false;
    });
});

importEl?.addEventListener("click", () => {
  clearError();
  if (importEl) importEl.disabled = true;
  const words = (importWordsEl?.value ?? "").trim().split(/\s+/).filter(Boolean);
  void core
    .vaultImport({ words, password: passwordEl?.value ?? "" })
    .then(async (response) => {
      clearCreateInputs();
      clearPreview();
      showAddress(response);
      await refreshStatus();
    })
    .catch((error) => {
      clearCreateInputs();
      showError(error);
    })
    .finally(() => {
      if (importEl) importEl.disabled = false;
    });
});

pushOnEl?.addEventListener("click", () => {
  clearError();
  void core
    .pushSetEnabled(true)
    .then(renderPush)
    .catch(showError);
});

pushOffEl?.addEventListener("click", () => {
  clearError();
  void core
    .pushSetEnabled(false)
    .then(renderPush)
    .catch(showError);
});

void core
  .coreInit({ locale: navigator.language || "en", appVersion: __APP_VERSION__ })
  .then(renderInit)
  .catch(showError);
