import type { CommandError, CoreInitResponse, PushState, VaultStatus } from "@keel/contracts";

import { createAndroidCoreClient } from "./core";
import "./styles.css";

const core = createAndroidCoreClient();

const app = document.querySelector<HTMLDivElement>("#app");

if (app) {
  app.innerHTML = `
    <main class="keel">
      <header class="keel-header">
        <strong>Keel</strong>
        <span id="contract">Android shell</span>
      </header>

      <section class="keel-panel">
        <h2>Vault</h2>
        <dl id="vault">
          <dt>State</dt><dd id="vault-state">loading</dd>
          <dt>Biometric</dt><dd id="vault-biometric">-</dd>
          <dt>Strong biometric</dt><dd id="vault-strong">-</dd>
          <dt>Pattern</dt><dd id="vault-pattern">-</dd>
          <dt>Duress</dt><dd id="vault-duress">-</dd>
        </dl>
        <div class="keel-row">
          <input id="password" type="password" autocomplete="current-password" placeholder="Password" />
          <button id="unlock" type="button">Unlock</button>
          <button id="lock" type="button">Lock</button>
        </div>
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
const patternEl = document.querySelector<HTMLElement>("#vault-pattern");
const duressEl = document.querySelector<HTMLElement>("#vault-duress");
const passwordEl = document.querySelector<HTMLInputElement>("#password");
const unlockEl = document.querySelector<HTMLButtonElement>("#unlock");
const lockEl = document.querySelector<HTMLButtonElement>("#lock");
const pushEl = document.querySelector<HTMLElement>("#push");
const pushOnEl = document.querySelector<HTMLButtonElement>("#push-on");
const pushOffEl = document.querySelector<HTMLButtonElement>("#push-off");
const eventsEl = document.querySelector<HTMLOListElement>("#events");
const errorEl = document.querySelector<HTMLElement>("#error");

function renderVault(status: VaultStatus) {
  if (stateEl) stateEl.textContent = status.state;
  if (biometricEl) biometricEl.textContent = status.biometric;
  if (strongEl) strongEl.textContent = String(status.strongBiometric);
  if (patternEl) patternEl.textContent = String(status.hasPattern);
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
    logEvent(name, payload);
    void refreshStatus();
  });
}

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
