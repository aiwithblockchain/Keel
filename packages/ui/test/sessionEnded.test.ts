import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";
import { isSessionEndedCode } from "../src/sessionAutoLogin.ts";
import {
  clearSessionInvalidation,
  getSessionInvalidation,
  getSessionInvalidationEpoch,
  isSessionInvalidated,
  markSessionInvalidated,
} from "../src/sessionState.ts";

function source(path: string): string {
  return readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
}

const keel = source("KeelApp.tsx");
const screen = source("SessionEndedScreen.tsx");
const chats = source("ChatsScreen.tsx");
const autoLogin = source("sessionAutoLogin.ts");
const css = source("sessionEnded.css");

function slice(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = text.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return text.slice(from, to);
}

test("root priority is deletion gate > onboarding > session invalidated > lock > terms/AppTabs", () => {
  const gate = slice(keel, "{deleteGateBlocking ? (", "</div>\n      {!sessionInvalidated");
  assert.match(
    gate,
    /^\{deleteGateBlocking \? \(\s*<AccountDeletionGate/,
  );
  assert.match(
    gate,
    /\) : vault === "uninitialized" \? \(\s*<Onboarding/,
  );
  assert.match(
    gate,
    /\) : sessionInvalidated && sessionInvalidation \? \(\s*<SessionEndedScreen/,
  );
  assert.match(gate, /\) : locked \? \(\s*<LockScreen/);
  assert.match(
    gate,
    /\) : termsStale && termsRecord && termsDeleteOpen \? \(\s*<AccountDeletionPage/,
  );
  assert.match(gate, /\) : termsStale && termsRecord \? \(\s*<TermsGate/);
  assert.match(gate, /\) : \(\s*<AppTabs/);
  // The deletion gate outranks onboarding, the 4409 screen, lock and terms;
  // onboarding stays the whitelist only when no deletion session is present.
  const deletionAt = gate.indexOf("deleteGateBlocking ? (");
  const onboardingAt = gate.indexOf(') : vault === "uninitialized" ? (');
  const invalidatedAt = gate.indexOf(") : sessionInvalidated && sessionInvalidation ? (");
  const lockAt = gate.indexOf(") : locked ? (");
  const tabsAt = gate.indexOf("<AppTabs");
  assert.ok(
    deletionAt >= 0 &&
      onboardingAt > deletionAt &&
      invalidatedAt > onboardingAt &&
      lockAt > invalidatedAt &&
      tabsAt > lockAt,
  );
});

test("KeelApp arms the global gate only from terminal ws-status before core_init", () => {
  const wsAt = keel.indexOf('core.subscribeUiEvent("ws-status", (payload) => {');
  const initAt = keel.indexOf("core.coreInit({ locale: osLocale");
  assert.ok(wsAt > 0 && initAt > wsAt);
  const handler = slice(keel, 'core.subscribeUiEvent("ws-status", (payload) => {', 'core.subscribeUiEvent("app-locked"');
  assert.match(handler, /payload\.state !== "stopped"/);
  assert.match(handler, /!isSessionEndedCode\(payload\.closeCode\)/);
  assert.match(handler, /const firstEntry = !isSessionInvalidated\(\);/);
  assert.match(handler, /markSessionInvalidated\(payload\.closeCode\);/);
  assert.match(handler, /syncCursor\.clear\(\);/);
  assert.match(handler, /abortOutbox\("logout"\);/);
  assert.match(handler, /clearVoicePlayed\(\);/);
  assert.match(handler, /clearSessionView\(\);/);
  assert.match(handler, /if \(bootRef\.current === "ready"\) \{\s*void reconcile\(\);\s*\}/);
  // session-updated only reacts to the logout payload; it cannot set or clear
  // invalidation (so explicit logout/erase never enters the third screen).
  const sessionAt = keel.indexOf('core.subscribeUiEvent("session-updated", (payload)');
  const bioAt = keel.indexOf('core.subscribeUiEvent("bio-invalidated"', sessionAt);
  const sessionBlock = keel.slice(sessionAt, bioAt);
  assert.match(sessionBlock, /if \(!payload\.loggedIn\)/);
  assert.doesNotMatch(sessionBlock, /markSessionInvalidated|clearSessionInvalidation/);
  // Every terminal code only reaches the handler through isSessionEndedCode.
  assert.match(autoLogin, /export const SESSION_ENDED_CLOSE_CODES = \[4401, 4403, 4409\] as const;/);
});

test("entering invalidated unmounts AppTabs and clears root overlays and effects", () => {
  // Root home/unlock/sync/network/push effects stay quiet under the gate.
  assert.match(keel, /const homeVisible =\s*!sessionInvalidated &&/);
  assert.match(keel, /const unlockedNow =\s*!sessionInvalidated &&/);
  assert.match(
    keel,
    /const refreshPushStatus = useCallback\(async \(\): Promise<PushState \| null> => \{\s*if \(isSessionInvalidated\(\)\) \{\s*return null;\s*\}/,
  );
  assert.match(
    keel,
    /const syncTick = useIncrementalSync\(core, platform, unlockedNow\);/,
  );
  const cleanup = slice(keel, "// A terminal session end closes every root overlay", "useEffect(() => () => stopScan(), [stopScan]);");
  for (const statement of [
    /if \(!sessionInvalidated\) \{\s*return;\s*\}/,
    /syncCursor\.clear\(\);/,
    /abortOutbox\("logout"\);/,
    /clearVoicePlayed\(\);/,
    /clearSessionView\(\);/,
    /permissionSetup\.setupCancel\(\);/,
    /networkPermission\.reset\(\);/,
    /setNetworkFailed\(false\);/,
    /setTermsDeleteOpen\(false\);/,
    /setMainSurfaceReady\(false\);/,
    /setScanOpen\(false\);/,
    /setScannedAddress\(null\);/,
    /setScanToast\(null\);/,
    /finishStrongPrompt\(\);/,
    /connectionMonitor\.stop\(\);/,
    /void stopScan\(\);/,
  ]) {
    assert.match(cleanup, statement);
  }
  // Overlays cannot render even before the cleanup effect runs.
  assert.match(
    keel,
    /const scanActive = scanVisible && !sessionInvalidated && !deleteGateBlocking;/,
  );
  assert.match(
    keel,
    /\{!sessionInvalidated &&\s*!deleteGateBlocking &&\s*!locked &&\s*vault === "unlocked" &&\s*!scanActive &&\s*!permissionSetupActive &&\s*networkPermissionView\.dialogOpen \? \(/,
  );
  assert.match(keel, /\{scanActive \? \(\s*<ScanOverlay/);
  assert.match(
    keel,
    /\{scanToast !== null && !sessionInvalidated && !deleteGateBlocking \? \(/,
  );
  assert.match(
    keel,
    /\{strongOpen && !sessionInvalidated && !deleteGateBlocking \? \(/,
  );
  assert.match(
    keel,
    /sessionInvalidated \|\|\s*deleteGateBlocking \|\|\s*termsGateVisible/,
  );
  // Invalidated branch never includes AppTabs/Settings/Chats or CHECKING.
  const gate = slice(keel, ") : sessionInvalidated && sessionInvalidation ? (", ") : locked ? (");
  assert.match(gate, /<SessionEndedScreen/);
  assert.doesNotMatch(gate, /AppTabs|SettingsScreen|ChatsScreen|CHECKING|Checking/);
  // Erase/new-vault and explicit actions clear the in-memory gate.
  assert.match(
    keel,
    /if \(vault === "uninitialized" && sessionInvalidated && !deleteGateBlocking\) \{\s*clearSessionInvalidation\(\);/,
  );
  assert.match(keel, /clearSessionView\(\);\s*clearSessionInvalidation\(\);\s*dispatch\(\{ type: "status", state: "uninitialized" \}\);/);
  assert.match(
    keel,
    /resetPromptForUninitialized\(\);(?:(?!dispatch)[\s\S])*?clearSessionInvalidation\(\);\s*dispatch\(\{ type: "status", state: "uninitialized" \}\);/,
  );
});

test("SessionEndedScreen is a static, full-screen third screen without sensitive data", () => {
  assert.match(screen, /className="ended-screen"/);
  assert.match(screen, /className="ended-brand"/);
  assert.match(screen, /useSystemBarsSurface\("lock"\)/);
  assert.match(screen, /<h1 id="keel-session-ended-title">\{title\}<\/h1>/);
  // Steven 终稿: 4409 uses "已在其它地方登录", 4401/4403 use "登录已失效".
  assert.match(screen, /const expired = invalidated\.closeCode !== 4409;/);
  assert.match(screen, /const title = expired \? copy\.expiredTitle : copy\.title;/);
  assert.match(screen, /const body = expired \? copy\.expiredBody : copy\.body;/);
  assert.match(screen, /\{copy\.help\}/);
  assert.match(screen, /invalidated\.reason === "again"/);
  assert.match(screen, /copy\.again/);
  // No address, nickname, membership, messages, seed or vault export surfaces.
  assert.doesNotMatch(
    screen,
    /sessionView|displayAddress|mnemonic|membership|nickname|profile|conversation|seed/i,
  );
  // Third-screen copy is root-level, both locales, and exact for the title.
  assert.equal(STRINGS["zh-Hans"].sessionEnded.title, "已在其它地方登录");
  assert.equal(STRINGS.en.sessionEnded.title, "Signed in elsewhere");
  assert.equal(STRINGS["zh-Hans"].sessionEnded.relogin, "在本机重新登录");
  assert.equal(STRINGS.en.sessionEnded.relogin, "Sign in on this device");
  assert.equal(
    STRINGS["zh-Hans"].sessionEnded.reloginProgress,
    "正在恢复连接，请稍候",
  );
  assert.equal(
    STRINGS.en.sessionEnded.reloginProgress,
    "Restoring connection, please wait",
  );
  assert.equal(STRINGS["zh-Hans"].sessionEnded.expiredTitle, "登录已失效");
  assert.equal(STRINGS.en.sessionEnded.expiredTitle, "Session expired");
  // 4401/4403 and 4409 must not share one title (final copy, not unified).
  for (const locale of ["en", "zh-Hans"] as const) {
    assert.notEqual(
      STRINGS[locale].sessionEnded.title,
      STRINGS[locale].sessionEnded.expiredTitle,
    );
  }
  assert.doesNotMatch(source("i18n.ts"), /在此设备重新登录/);
  assert.equal(
    STRINGS["zh-Hans"].sessionEnded.expiredBody,
    "此设备已退出登录，请重新登录以继续使用。",
  );
  assert.equal(
    STRINGS.en.sessionEnded.expiredBody,
    "This device has been signed out. Sign in again to continue.",
  );
  for (const locale of ["en", "zh-Hans"] as const) {
    const copy = STRINGS[locale].sessionEnded;
    assert.ok(copy.body.length > 0);
    assert.ok(copy.help.length > 0);
    assert.ok(copy.confirmTitle.length > 0);
    assert.ok(copy.confirmBody.length > 0);
    assert.ok(copy.confirmVerifyNote.length > 0);
    assert.ok(copy.confirm.length > 0);
    assert.ok(copy.cancel.length > 0);
    assert.ok(copy.verifyTitle.length > 0);
    assert.ok(copy.verifyBody.length > 0);
    assert.ok(copy.unlock.length > 0);
    assert.ok(STRINGS[locale].lock.biometricPrompting.length > 0);
    assert.ok(STRINGS[locale].lock.retryBiometrics.length > 0);
    assert.ok(copy.busy.length > 0);
    assert.ok(copy.reloginProgress.length > 0);
    assert.ok(copy.retry.length > 0);
    assert.ok(copy.offline.length > 0);
    assert.ok(copy.failed.length > 0);
    assert.ok(copy.again.length > 0);
    assert.ok(copy.expiredBody.length > 0);
  }
  // Semantic-token styles, with the primary action above the safe area.
  assert.match(css, /\.ended-screen \{[^}]*display: flex;[^}]*flex-direction: column;/);
  assert.match(css, /\.ended-actions \{[^}]*margin-top: auto;/);
  assert.match(
    css,
    /\.ended-error \{[^}]*border-color: var\(--danger-border\);[^}]*background: var\(--danger-alert-bg\);[^}]*color: var\(--danger-alert-ink\);/,
  );
  assert.match(css, /\.ended-error strong \{[^}]*color: var\(--danger-alert-ink\);/);
  assert.match(css, /\.ended-progress \{[^}]*display: flex;[^}]*align-items: center;/);
  assert.match(
    css,
    /\.ended-spinner \{[^}]*border-top-color: var\(--accent\);[^}]*animation: ended-spin/,
  );
  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.ended-spinner \{\s*animation: none;/,
  );
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});

test("sessionEnded copy exactly matches Steven's final copy table", () => {
  assert.deepEqual(STRINGS["zh-Hans"].sessionEnded, {
    title: "已在其它地方登录",
    body: "同一地址同一时间只能在一台设备上登录。此设备已退出登录，你可以在这里重新登录，并使其他设备上的登录失效。",
    help: "如非本人操作，可重新登录使其下线。",
    relogin: "在本机重新登录",
    confirmTitle: "重新登录并让其他设备下线？",
    confirmBody:
      "继续后，其他设备上的登录会立即失效，本机将恢复使用；其他设备已退出时，本机可直接恢复登录。",
    confirmVerifyNote: "继续后需要验证你的密码或生物识别。",
    confirm: "继续",
    cancel: "取消",
    verifyTitle: "验证身份",
    verifyBody: "输入密码或使用生物识别，以重新登录并使其他设备下线。",
    unlock: "解锁并重新登录",
    busy: "正在重新登录…",
    reloginProgress: "正在恢复连接，请稍候",
    retry: "重试",
    offline: "无法连接网络，请检查网络后重试。",
    failed: "重新登录失败，请重试。",
    again: "刚刚重新登录后，又在其他地方登录。本机不会自动重试。",
    expiredTitle: "登录已失效",
    expiredBody: "此设备已退出登录，请重新登录以继续使用。",
  });
  assert.deepEqual(STRINGS.en.sessionEnded, {
    title: "Signed in elsewhere",
    body: "This address can stay signed in on one device at a time. This device has been signed out. Sign in again here to sign out the other device.",
    help: "If this wasn’t you, signing in again will sign them out.",
    relogin: "Sign in on this device",
    confirmTitle: "Sign in here and sign out the other device?",
    confirmBody:
      "If you continue, the other device will be signed out immediately and this device will resume. If the other device has already signed out, this device resumes directly.",
    confirmVerifyNote: "You’ll verify your password or biometrics to continue.",
    confirm: "Continue",
    cancel: "Cancel",
    verifyTitle: "Verify it’s you",
    verifyBody:
      "Enter your password or use biometrics to sign in here and sign out the other device.",
    unlock: "Unlock and sign in",
    busy: "Signing in…",
    reloginProgress: "Restoring connection, please wait",
    retry: "Try again",
    offline: "Couldn’t connect. Check your network and try again.",
    failed: "Couldn’t sign in. Try again.",
    again:
      "Signed in elsewhere again right after you signed in here. This device won’t retry automatically.",
    expiredTitle: "Session expired",
    expiredBody: "This device has been signed out. Sign in again to continue.",
  });
});

test("boot hydration waits for initial session_status before mounting AppTabs/terms", () => {
  const bootEffect = slice(
    keel,
    "// Let the bridge finish attaching so init-time event replays land.",
    "const homeVisible =",
  );
  // Existing APIs only: core_init then the initial session_status snapshot,
  // both awaited before boot becomes ready.
  assert.match(
    bootEffect,
    /await waitForUiEvents\(core\);\s*const response = await core\.coreInit\(\{ locale: osLocale, appVersion \}\);\s*\/\/ Hydration gate:[\s\S]*?const session = await core\.sessionStatus\(\);/,
  );
  const thenBlock = slice(bootEffect, ".then(({ response, session, deletionGate }) => {", ".catch(");
  assert.match(thenBlock, /connection\?\.state === "stopped"/);
  assert.match(thenBlock, /isSessionEndedCode\(connection\.closeCode\)/);
  assert.match(thenBlock, /!isSessionInvalidated\(\)/);
  assert.match(thenBlock, /markSessionInvalidated\(connection\.closeCode\);/);
  const markAt = thenBlock.indexOf("markSessionInvalidated(connection.closeCode)");
  const readyAt = thenBlock.indexOf('setBoot("ready")');
  assert.ok(markAt > 0 && readyAt > markAt, "gate settles before boot ready");
  // A rejected initial session_status lands in boot failed, never ready.
  assert.match(
    bootEffect,
    /\.catch\(\(\) => \{\s*if \(!cancelled\) \{\s*setBoot\("failed"\);/,
  );
  // A single ready transition, only after the hydrate gate; loading/failed
  // early returns never contain AppTabs/terms/SessionEnded content.
  assert.equal((bootEffect.match(/setBoot\("ready"\)/g) ?? []).length, 1);
  const bootScreens = slice(keel, 'if (boot === "failed") {', "const lockMode =");
  assert.doesNotMatch(
    bootScreens,
    /AppTabs|TermsGate|AccountDeletionPage|SessionEndedScreen/,
  );
});

test("initial session_status hydrate covers lost ws-status and terminal codes only", () => {
  const bootEffect = slice(
    keel,
    "// Let the bridge finish attaching so init-time event replays land.",
    "const homeVisible =",
  );
  const thenBlock = slice(bootEffect, ".then(({ response, session, deletionGate }) => {", ".catch(");
  // The status snapshot alone can enter the gate even if ws-status is lost:
  // both entry points share the same terminal-code gate.
  assert.match(thenBlock, /const connection = session\.connection;/);
  assert.match(thenBlock, /connection\?\.state === "stopped"/);
  assert.match(thenBlock, /isSessionEndedCode\(connection\.closeCode\)/);
  assert.match(thenBlock, /!isSessionInvalidated\(\)/);
  assert.match(thenBlock, /markSessionInvalidated\(connection\.closeCode\);/);
  for (const code of [4401, 4403, 4409]) {
    assert.equal(isSessionEndedCode(code), true);
  }
  for (const code of [1000, 4400, 1006, 0, -1, null, undefined]) {
    assert.equal(isSessionEndedCode(code), false, `non-terminal ${String(code)}`);
  }
  // SessionStatus.connection is the existing contract field (no new fields).
  const contracts = readFileSync(
    new URL("../../contracts/src/events.ts", import.meta.url),
    "utf8",
  );
  assert.match(contracts, /export interface WsStatusPayload \{[\s\S]*?state: WsConnectionState;[\s\S]*?closeCode\?: number;/);
  const messaging = readFileSync(
    new URL("../../contracts/src/messaging.ts", import.meta.url),
    "utf8",
  );
  assert.match(messaging, /export interface SessionStatus \{[\s\S]*?connection\?: WsStatusPayload;/);
});

test("ws-status and session_status hydration are idempotent across order and duplicates", () => {
  clearSessionInvalidation();
  // Status-like snapshot first, later duplicate event with another code:
  // first entry wins, the object is not overwritten and no listener re-emits.
  markSessionInvalidated(4409);
  const first = getSessionInvalidation();
  assert.deepEqual(first, { closeCode: 4409, reason: "replaced" });
  markSessionInvalidated(4401);
  assert.equal(getSessionInvalidation(), first);
  assert.equal(isSessionInvalidated(), true);
  clearSessionInvalidation();
  // Event first, late snapshot: the boot branch skips duplicate mark/cleanup
  // because the gate is already set, and both root handlers only clean once.
  assert.match(keel, /const firstEntry = !isSessionInvalidated\(\);/);
  const thenBlock = slice(
    keel,
    ".then(({ response, session, deletionGate }) => {",
    ".catch(",
  );
  const bootGuard = thenBlock.indexOf("!isSessionInvalidated()");
  const bootMark = thenBlock.indexOf("markSessionInvalidated(connection.closeCode)");
  assert.ok(bootGuard > 0 && bootMark > bootGuard);
  // Repeated same-code terminal events stay in the same gate state; the
  // epoch advances so an in-flight relogin fails closed.
  markSessionInvalidated(4409);
  const epoch = getSessionInvalidationEpoch();
  const again = getSessionInvalidation();
  markSessionInvalidated(4409);
  assert.equal(getSessionInvalidation(), again);
  assert.equal(getSessionInvalidationEpoch(), epoch + 1);
  clearSessionInvalidation();
});

test("relogin requires confirm, fresh unlock verification and only then sessionLogin", () => {
  // Opening relogin only opens the confirmation modal; no login request.
  const openRelogin = slice(screen, "function openRelogin()", "async function beginRelogin");
  assert.match(openRelogin, /setStage\("confirm"\)/);
  assert.doesNotMatch(openRelogin, /sessionLogin|vaultUnlock|beginRelogin/);
  assert.match(screen, /onClick=\{openRelogin\}/);
  // Confirmation Continue moves to verification, never straight to login.
  const confirm = slice(screen, "<h2 id=\"keel-session-ended-confirm-title\">", "</>");
  assert.match(confirm, /onClick=\{openVerify\}/);
  assert.doesNotMatch(confirm, /sessionLogin|beginRelogin/);
  assert.match(screen, /function openVerify\(\)[\s\S]*?setStage\("verify"\)/);
  // Cancellation (button, backdrop, back, Escape) returns to the gate.
  assert.match(screen, /onClick=\{closeModal\}/);
  assert.match(screen, /function closeModal\(\)[\s\S]*?setStage\("gate"\)[\s\S]*?setPassword\(""\)/);
  assert.match(screen, /platform\.subscribeBackButton\(\(\) => \{[\s\S]*?stageRef\.current !== "gate"[\s\S]*?setStage\("gate"\)/);
  assert.match(screen, /stage !== "gate" && !reloginBusy/);
  // The gate never opens the network itself; session_login preflight does.
  assert.doesNotMatch(screen, /networkEnable/);
  // Password path: local vaultUnlock first, then automatic relogin.
  const password = slice(screen, "async function verifyPassword()", "async function verifyBiometric()");
  assert.match(password, /if \(!password\) \{\s*setVerifyError\(t\.lock\.emptyPassword\);/);
  assert.match(password, /const next = await core\.vaultUnlock\(password\);/);
  assert.match(password, /if \(next\.state === "unlocked"\) \{\s*onVerified\(next\);\s*setStage\("gate"\);\s*setVerifyError\(""\);\s*void beginRelogin\(attemptEpoch\);/);
  assert.match(password, /code === "AUTH_FAILED"[\s\S]*?setVerifyError\(t\.lock\.wrongPassword\)/);
  assert.match(password, /core\s*\.vaultStatus\(\)[\s\S]*?next\.state === "uninitialized"[\s\S]*?onUninitialized\(\)/);
  assert.doesNotMatch(password, /sessionLogin/);
  // Biometric path is gated by the normal unlock policy and reuses the
  // existing vaultUnlockBiometric, never skipping verification.
  assert.match(screen, /const canBiometric =\s*!bioInvalid &&\s*!bioSuppressed &&\s*status\?\.biometricEnabled === true &&\s*status\.biometric === "available" &&\s*status\.strongBiometric &&\s*!status\.duressEnabled &&\s*typeof core\.vaultUnlockBiometric === "function";/);
  const biometric = slice(screen, "async function verifyBiometric()", "const expired =");
  assert.match(biometric, /const next = await unlockBiometric\.call\(core\);/);
  assert.match(biometric, /if \(next\.state === "unlocked"\) \{\s*onVerified\(next\);\s*setStage\("gate"\);\s*setVerifyError\(""\);\s*void beginRelogin\(attemptEpoch\);/);
  assert.match(biometric, /BIOMETRIC_KEY_INVALIDATED[\s\S]*?setBioSuppressed\(true\)/);
  assert.match(biometric, /BIOMETRIC_LOCKOUT[\s\S]*?bioLockout\.start\(/);
  assert.match(screen, /t\.lock\.biometricLockout\(bioLockout\.remainingSeconds\)/);
  assert.doesNotMatch(biometric, /sessionLogin/);
  // Password is cleared on background, input never shows plaintext.
  assert.match(screen, /document\.visibilityState === "hidden"[\s\S]*?setPassword\(""\)/);
  assert.match(screen, /type="password"/);
  assert.match(screen, /autoComplete="off"/);
  // No auto-login from an effect or mount path.
  assert.doesNotMatch(screen, /autoLoginIfNeeded/);
  assert.equal((screen.match(/beginRelogin\(/g) ?? []).length >= 2, true);
  const mountsOrEffects = screen.match(/useEffect\([\s\S]*?\}, \[[^\]]*\]\);/g) ?? [];
  for (const effect of mountsOrEffects) {
    assert.doesNotMatch(effect, /beginRelogin|sessionLogin|vaultUnlock/);
    assert.doesNotMatch(effect, /verifyBiometric|verifyPassword|core\.|networkEnable/);
    if (/autoBiometric|consumeAutoAttempt/.test(effect)) {
      assert.match(effect, /stage === "verify" && bioLockout\.active/);
      assert.match(effect, /consumeAutoAttempt\(\)/);
    }
  }
  // Auto biometrics may only re-enter the guarded verify function.
  const autoConfig = slice(
    screen,
    "const autoBiometric = useAutoBiometricPrompt({",
    "const autoAttemptPending =",
  );
  assert.match(
    autoConfig,
    /onPrompt: \(attemptId\) => \{\s*autoBiometricAttemptRef\.current = attemptId;\s*void verifyBiometric\(\);\s*\},/,
  );
  assert.doesNotMatch(
    autoConfig,
    /core\.|sessionLogin|beginRelogin|verifyPassword|networkEnable|vaultUnlock/,
  );
});

test("relogin is single-flight and keeps NETWORK, RATE_LIMITED and AUTH_FAILED on the gate", () => {
  assert.match(screen, /const loginOnce = useMemo\(\(\) => singleFlight\(\(\) => core\.sessionLogin\(\)\), \[core\]\);/);
  const begin = slice(screen, "async function beginRelogin(", "async function verifyPassword()");
  assert.match(begin, /if \(reloginInFlight\.current\) \{\s*return;\s*\}/);
  // A newer terminal close or erase during verification gates session_login.
  assert.match(
    begin,
    /if \(\s*!isSessionInvalidated\(\) \|\|\s*getSessionInvalidationEpoch\(\) !== attemptEpoch\s*\) \{\s*setReloginError\("failed"\);\s*return;\s*\}/,
  );
  assert.match(begin, /reloginInFlight\.current = true;\s*setReloginBusy\(true\);/);
  assert.match(begin, /const session = await loginOnce\(\);/);
  assert.doesNotMatch(begin, /networkEnable/);
  const loginCallAt = begin.indexOf("await loginOnce()");
  const lastGuardAt = begin.lastIndexOf(
    "getSessionInvalidationEpoch() !== attemptEpoch",
    loginCallAt,
  );
  assert.ok(lastGuardAt > 0 && lastGuardAt < loginCallAt, "epoch check precedes login");
  assert.match(begin, /if \(!session\.loggedIn\) \{\s*setReloginError\("failed"\);\s*return;\s*\}/);
  assert.equal(
    (begin.match(/getSessionInvalidationEpoch\(\) !== attemptEpoch/g) ?? [])
      .length >= 3,
    true,
  );
  assert.match(begin, /rememberLoginCooldownUntil\(null\);\s*setCooldownUntil\(null\);\s*onSignedIn\(\);/);
  assert.match(begin, /code === "NETWORK"[\s\S]*?setReloginError\("offline"\)/);
  assert.match(begin, /code === "RATE_LIMITED"[\s\S]*?rateLimitUntil\(error\?\.retryAfterMs, now\)[\s\S]*?rememberLoginCooldownUntil\(until\);[\s\S]*?setReloginError\("rateLimited"\)/);
  assert.match(begin, /else \{\s*setReloginError\("failed"\);/);
  assert.match(begin, /console\.warn\(\s*`\[keel\] session relogin failed code=\$\{code\}/);
  assert.doesNotMatch(begin, /console\.warn\([^`]*(password|mnemonic|address|token)/i);
  // The retry button re-verifies directly (no second confirm) after failure.
  assert.match(screen, /if \(reloginError !== ""\) \{[\s\S]*?openVerify\(\);\s*return;\s*\}/);
  // Gate errors and countdown labels.
  assert.match(screen, /reloginError === "rateLimited"[\s\S]*?t\.chats\.rateLimitTitle[\s\S]*?t\.chats\.rateLimitWait\(rateLimitLeft\)/);
  assert.match(screen, /reloginError === "offline" \? copy\.offline : copy\.failed/);
  assert.match(screen, /disabled=\{reloginBusy \|\| rateLimitWaiting\}/);
  assert.match(screen, /reloginBusy\s*\?\s*copy\.busy\s*:\s*rateLimitWaiting\s*\?\s*t\.chats\.rateLimitRetry\(rateLimitLeft\)/);
  assert.match(screen, /const timer = setInterval\(\(\) => \{[\s\S]*?rateLimitRemaining\(cooldownUntil, now\) === 0[\s\S]*?clearInterval\(timer\)/);
  // KeelApp updates vault UI on verified unlock and clears invalidation only
  // on a successful relogin.
  assert.match(
    keel,
    /onVerified=\{\(next\) => \{\s*applyVaultStatus\(next\);\s*dispatch\(\{ type: "explicit-unlock" \}\);\s*\}\}/,
  );
  assert.match(
    keel,
    /onSignedIn=\{\(\) => \{\s*onboardingCreatedRef\.current = false;\s*clearSessionInvalidation\(\{ reloginSucceeded: true \}\);\s*syncCursor\.clear\(\);\s*void refreshSessionView\(core\);\s*\}\}/,
  );
  assert.match(keel, /onUninitialized=\{resetAfterErase\}/);
});

test("reloginBusy shows an accessible progress state and returns cleanly on success or failure", () => {
  const brandAt = screen.indexOf('<div className="ended-brand">');
  const progressAt = screen.indexOf("{reloginBusy ? (");
  const modalAt = screen.indexOf('{stage !== "gate" ? (');
  assert.ok(
    brandAt >= 0 && progressAt > brandAt && modalAt > progressAt,
    "brand stays mounted before the progress state and dialog",
  );
  assert.match(
    screen,
    /<div className="ended-brand">\s*<span className="brand-mark">K<\/span>\s*<strong>\{t\.brand\}<\/strong>\s*<\/div>/,
  );
  const progress = slice(screen, "{reloginBusy ? (", ") : null}");
  assert.match(progress, /className="ended-progress"/);
  assert.match(progress, /role="status"/);
  assert.match(progress, /aria-live="polite"/);
  assert.match(progress, /aria-atomic="true"/);
  assert.match(progress, /<span className="ended-spinner" aria-hidden="true" \/>/);
  assert.match(progress, /\{copy\.reloginProgress\}/);
  assert.doesNotMatch(progress, /AppTabs|SettingsScreen|ChatsScreen/);

  // Both verification successes enter the same pending state on the gate.
  const begin = slice(screen, "async function beginRelogin(", "async function verifyPassword()");
  const busyAt = begin.indexOf("setReloginBusy(true)");
  const loginAt = begin.indexOf("await loginOnce()");
  assert.ok(busyAt > 0 && loginAt > busyAt, "progress is set before the login awaits");
  for (const fn of ["verifyPassword", "verifyBiometric"]) {
    const nextFn = fn === "verifyPassword" ? "verifyBiometric" : "const expired =";
    const verify = slice(screen, `async function ${fn}()`, nextFn);
    assert.match(
      verify,
      /if \(next\.state === "unlocked"\) \{\s*onVerified\(next\);\s*setStage\("gate"\);\s*setVerifyError\(""\);\s*void beginRelogin\(attemptEpoch\);/,
    );
  }

  // The primary action is disabled and aria-busy while relogin is pending.
  assert.match(screen, /disabled=\{reloginBusy \|\| rateLimitWaiting\}/);
  assert.match(screen, /aria-busy=\{reloginBusy \|\| undefined\}/);
  assert.match(
    screen,
    /reloginBusy\s*\?\s*copy\.busy\s*:\s*rateLimitWaiting\s*\?\s*t\.chats\.rateLimitRetry\(rateLimitLeft\)\s*:\s*reloginError !== ""\s*\?\s*copy\.retry\s*:\s*copy\.relogin/,
  );

  // The third screen consumes back and never surfaces tab controls.
  const back = slice(screen, "platform.subscribeBackButton(() => {", "}),\n    [platform],");
  assert.match(back, /if \([\s\S]*?stageRef\.current !== "gate"[\s\S]*?!verifyInFlight\.current[\s\S]*?!bioInFlight\.current[\s\S]*?!reloginInFlight\.current[\s\S]*?\) \{\s*autoBiometricAttemptRef\.current = null;\s*setStage\("gate"\);/);
  assert.match(back, /return true;/);
  assert.doesNotMatch(back, /return false;/);
  assert.doesNotMatch(screen, /AppTabs|activeTab|tab-exit/i);

  // Success clears cooldown and hands off to the root gate to mount the app.
  const success = slice(begin, "rememberLoginCooldownUntil(null);", "} catch (failure) {");
  assert.match(
    success,
    /rememberLoginCooldownUntil\(null\);\s*setCooldownUntil\(null\);\s*onSignedIn\(\);/,
  );
  assert.doesNotMatch(success, /setReloginError\(/);
  assert.match(
    keel,
    /onSignedIn=\{\(\) => \{\s*onboardingCreatedRef\.current = false;\s*clearSessionInvalidation\(\{ reloginSucceeded: true \}\);/,
  );

  // Failure returns to the retryable error gate and clears the busy state.
  assert.match(begin, /code === "NETWORK"[\s\S]*?setReloginError\("offline"\)/);
  assert.match(begin, /else \{\s*setReloginError\("failed"\);/);
  assert.match(
    begin,
    /} finally \{\s*reloginInFlight\.current = false;\s*if \(mountedRef\.current\) \{\s*setReloginBusy\(false\);\s*\}\s*\}/,
  );
  assert.match(
    screen,
    /reloginError !== "" \? \(\s*<div className="ended-error" role="alert">/,
  );
  assert.match(screen, /reloginError === "offline" \? copy\.offline : copy\.failed/);
  // Progress is tied to reloginBusy, so it is visible in pending only.
  const progressCondition = slice(screen, "{reloginBusy ? (", ") : null}");
  assert.doesNotMatch(progressCondition, /reloginError/);
});

test("stale relogin errors clear on active, cooldown expiry, and online without requests", () => {
  const active = slice(
    screen,
    "const stop = platform.subscribeAppState((state) => {",
    "}, [platform]);",
  );
  assert.match(active, /if \(state === "active"\) \{/);
  assert.match(
    active,
    /setReloginError\(\(current\) =>\s*current === "offline" \|\| current === "failed" \? "" : current,?\s*\);/,
  );
  assert.doesNotMatch(active, /current === "rateLimited"/);
  assert.doesNotMatch(active, /sessionLogin|beginRelogin|vaultUnlock|networkEnable/);

  const timer = slice(screen, "const timer = setInterval(() => {", "}, 1000);");
  assert.match(
    timer,
    /if \(rateLimitRemaining\(cooldownUntil, now\) === 0\) \{[\s\S]*?clearInterval\(timer\);[\s\S]*?setReloginError\(\(current\) =>\s*current === "rateLimited" \? "" : current,?\s*\);/,
  );
  assert.doesNotMatch(timer, /current === "offline"|current === "failed"/);

  const online = slice(
    screen,
    "const onOnline = () => {",
    'window.addEventListener("online", onOnline);',
  );
  assert.match(
    online,
    /setReloginError\(\(current\) => \(current === "offline" \? "" : current\)\);/,
  );
  assert.doesNotMatch(online, /current === "rateLimited"|current === "failed"/);
  assert.doesNotMatch(
    online,
    /sessionLogin|beginRelogin|vaultUnlock|networkEnable|fetch\(/,
  );
  assert.match(screen, /window\.addEventListener\("online", onOnline\);/);
  assert.match(
    screen,
    /return \(\) => window\.removeEventListener\("online", onOnline\);/,
  );

  // Confirmation modal and relogin flow stay intact.
  assert.match(
    screen,
    /function openRelogin\(\)[\s\S]*?if \(reloginError !== ""\) \{[\s\S]*?openVerify\(\);\s*return;\s*\}[\s\S]*?setStage\("confirm"\);/,
  );
  const confirm = slice(
    screen,
    '<h2 id="keel-session-ended-confirm-title">',
    "</>",
  );
  assert.match(confirm, /onClick=\{openVerify\}/);
  assert.match(confirm, /onClick=\{closeModal\}/);
  const begin = slice(screen, "async function beginRelogin(", "async function verifyPassword()");
  assert.match(begin, /const session = await loginOnce\(\);/);
  assert.match(
    begin,
    /if \(!session\.loggedIn\) \{\s*setReloginError\("failed"\);\s*return;\s*\}/,
  );
  assert.match(
    begin,
    /rememberLoginCooldownUntil\(null\);\s*setCooldownUntil\(null\);\s*onSignedIn\(\);/,
  );
});

test("ChatsScreen no longer keeps a parallel ended notice or auto-login path", () => {
  assert.doesNotMatch(chats, /type Phase = [^\n]*"ended"/);
  assert.doesNotMatch(chats, /ended\.current|lastCloseCode|setPhase\("ended"\)/);
  assert.doesNotMatch(chats, /t\.chats\.sessionEnded/);
  assert.match(
    chats,
    /isSessionInvalidated: \(\) =>\s*isSessionInvalidated\(\)/,
    "the 4409 terminal gate remains connected to auto-login",
  );
  assert.match(
    chats,
    /isSessionInvalidated: \(\) =>\s*isSessionInvalidated\(\) \|\|\s*!isRequestGenerationCurrent\(requestEpoch\)/,
    "deletion-flow generation changes also suppress auto-login",
  );
  // Signed-out events in the deletion flow do not bootstrap; a plain logout
  // outside it still reaches the existing silent re-login.
  assert.match(
    chats,
    /if \(isSessionInvalidated\(\)\) \{\s*return;\s*\}\s*setPhase\("session"\);\s*if \(inDeleteFlow\) \{\s*return;\s*\}\s*void bootstrap\(\);/,
  );
  // Explicit logout stays on the existing sessionLogout -> lockVault path.
  const account = source("AccountPage.tsx");
  assert.match(account, /core\.sessionLogout\(\)[\s\S]{0,500}lockVault\(core\)/);
});
