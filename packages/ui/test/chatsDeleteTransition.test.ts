import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// packages/ui has no DOM renderer. These source-level tests pin event/await
// ordering and branch fail-closed behavior; they do not prove React runtime
// effect ordering, StrictMode remounts or real Promise scheduling.
function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

function sliceFrom(text: string, start: string, end: string): string {
  const startIndex = text.indexOf(start);
  assert.notEqual(startIndex, -1, `missing start: ${start}`);
  const endIndex = text.indexOf(end, startIndex + start.length);
  assert.notEqual(endIndex, -1, `missing end: ${end}`);
  return text.slice(startIndex, endIndex);
}

const chats = source("../src/ChatsScreen.tsx");
const appTabs = source("../src/AppTabs.tsx");
const settings = source("../src/SettingsScreen.tsx");
const accountPage = source("../src/AccountPage.tsx");
const keelApp = source("../src/KeelApp.tsx");

const runOnce = sliceFrom(
  chats,
  "const runOnce = useCallback",
  "// Returns a promise that settles after every queued rerun",
);
const bootstrap = sliceFrom(
  chats,
  "const bootstrap = useCallback",
  "useEffect(() => {\n    if (accountDeleteFlowActive)",
);
const recovery = sliceFrom(
  chats,
  "const verifyVaultRecovery = useCallback",
  "const retryConnection = useCallback",
);
const recoveryEffect = sliceFrom(
  chats,
  "useEffect(() => {\n    if (accountDeleteFlowActive)",
  "const retryConnection = useCallback",
);
const networkReady = sliceFrom(
  chats,
  "subscribeNetworkReady(() => {",
  "useEffect(() => {\n    const onOffline",
);
const onlineRecovery = sliceFrom(
  chats,
  "useEffect(() => {\n    const onOffline",
  "// A login that finished while the page was hidden",
);
const visibilityRecovery = sliceFrom(
  chats,
  "const onVisibility = () => {",
  'document.addEventListener("visibilitychange"',
);
const sessionEvent = sliceFrom(
  chats,
  'core.subscribeUiEvent("session-updated"',
  'core.subscribeUiEvent("push-wake"',
);
const openTab = sliceFrom(
  appTabs,
  "function openTab(tab: TabId)",
  "function onTabKeyDown",
);
const settingsDeleteSignal = sliceFrom(
  settings,
  "const previousAccountDeletingRef",
  "const restartRef",
);

test("deletion-page state reaches ChatsScreen through existing callbacks", () => {
  assert.match(accountPage, /onDeletingChange\?\.\(deleting\)/);
  assert.match(accountPage, /onClick=\{\(\) => setDeleting\(true\)\}/);
  assert.match(accountPage, /onBack=\{\(\) => setDeleting\(false\)\}/);
  assert.match(accountPage, /onDone=\{onDeleted\}/);

  assert.match(
    settings,
    /onAccountDeletingChange\?: \(deleting: boolean\) => void/,
  );
  assert.match(
    settingsDeleteSignal,
    /onAccountDeletingChangeRef\.current\?\.\(accountDeleting\)/,
  );
  assert.match(
    appTabs,
    /const \[accountDeleteFlowActive, setAccountDeleteFlowActive\]/,
  );
  assert.match(
    appTabs,
    /accountDeleteFlowActive=\{accountDeleteFlowActive\}/,
  );
  assert.match(
    appTabs,
    /onAccountDeletingChange=\{setAccountDeleteFlowActive\}/,
  );
  assert.match(chats, /accountDeleteFlowActive = false/);
});

test("signed-out erase event does not auto-bootstrap inside deletion flow", () => {
  assert.match(sessionEvent, /const inDeleteFlow = deleteFlowActiveRef\.current/);
  assert.match(sessionEvent, /if \(inDeleteFlow\) \{\s*deleteFlowEpochRef\.current \+= 1;/);
  assert.match(sessionEvent, /deleteRecoveryPendingRef\.current = true/);
  assert.match(
    sessionEvent,
    /setPhase\("session"\);\s*if \(inDeleteFlow\) \{\s*return;\s*\}\s*void bootstrap\(\);/,
  );
  assert.match(
    sessionEvent,
    /if \(isSessionInvalidated\(\)\) \{\s*return;\s*\}/,
    "4409 terminal ownership remains ahead of the ordinary logout bootstrap",
  );
});

test("pre-transition list fulfill and reject paths are generation-checked", () => {
  assert.match(runOnce, /const requestEpoch = deleteFlowEpochRef\.current/);
  assert.match(
    runOnce,
    /if \(\s*deleteFlowActiveRef\.current \|\|\s*deleteRecoveryPendingRef\.current\s*\)\s*\{\s*return;/,
  );
  assert.match(
    runOnce,
    /const gateOpen = await openGate\(\);\s*if \(!isRequestGenerationCurrent\(requestEpoch\)\)/,
  );
  assert.match(
    runOnce,
    /const list = await core\.conversationList\(\);[\s\S]*?!isRequestGenerationCurrent\(requestEpoch\)/,
  );
  assert.match(
    runOnce,
    /const metaCurrent = \(\) =>[\s\S]*?isRequestGenerationCurrent\(requestEpoch\)/,
    "request/block metadata from an old generation must not write rows",
  );

  const catchStart = runOnce.indexOf("} catch (failure) {");
  assert.notEqual(catchStart, -1);
  const catchBody = runOnce.slice(catchStart);
  const staleReturn = catchBody.indexOf(
    "!isRequestGenerationCurrent(requestEpoch)",
  );
  const authBranch = catchBody.indexOf('if (code === "AUTH_FAILED")');
  const firstErrorWrite = catchBody.indexOf('setErrorCode(code ?? "INTERNAL")');
  assert.ok(staleReturn >= 0);
  assert.ok(staleReturn < authBranch);
  assert.ok(staleReturn < firstErrorWrite);
});

test("bootstrap cannot log in or write errors across a deletion-flow edge", () => {
  assert.match(bootstrap, /const requestEpoch = deleteFlowEpochRef\.current/);
  assert.match(
    bootstrap,
    /if \(\s*deleteFlowActiveRef\.current \|\|\s*deleteRecoveryPendingRef\.current\s*\)\s*\{\s*deleteRecoveryPendingRef\.current = true;\s*return;\s*\}/,
    "network-ready and other triggers cannot bypass vault verification",
  );
  assert.match(
    bootstrap,
    /const gateOpen = await openGate\(\);\s*if \(!isRequestGenerationCurrent\(requestEpoch\)\)/,
  );
  assert.match(
    bootstrap,
    /isSessionInvalidated: \(\) =>\s*isSessionInvalidated\(\) \|\|\s*!isRequestGenerationCurrent\(requestEpoch\)/,
    "status resolving after the transition must not proceed to sessionLogin",
  );
  assert.match(
    bootstrap,
    /const outcome = await autoLoginIfNeeded\([\s\S]*?\}\);\s*if \(!isRequestGenerationCurrent\(requestEpoch\)\)/,
  );

  const catchStart = bootstrap.indexOf("} catch (failure) {");
  assert.notEqual(catchStart, -1);
  const catchBody = bootstrap.slice(catchStart);
  const staleGuard = catchBody.indexOf(
    "if (!isRequestGenerationCurrent(requestEpoch))",
  );
  const canApply = catchBody.indexOf("if (!canApply())");
  const firstErrorWrite = catchBody.indexOf("setErrorCode(code)");
  assert.ok(staleGuard >= 0);
  assert.ok(staleGuard < canApply);
  assert.ok(staleGuard < firstErrorWrite);
});

test("recovery is single-flight, timed out and guarded by epoch and attempt", () => {
  assert.match(chats, /const VAULT_STATUS_RECOVERY_TIMEOUT_MS = 5000/);
  assert.match(
    recovery,
    /if \(\s*deleteFlowActiveRef\.current \|\|\s*!deleteRecoveryPendingRef\.current \|\|\s*recoveryCheckInFlightRef\.current\s*\)\s*\{\s*return;/,
  );
  assert.match(
    recovery,
    /if \(!force && lastRecoveryCheckEpochRef\.current === recoveryEpoch\)\s*\{\s*return;\s*\}/,
    "automatic checks are capped per epoch; forced Retry bypasses that cap",
  );
  assert.match(
    recovery,
    /lastRecoveryCheckEpochRef\.current = recoveryEpoch/,
  );
  assert.match(recovery, /recoveryCheckInFlightRef\.current = true/);
  assert.match(
    recovery,
    /const attempt = \(recoveryAttemptRef\.current \+= 1\)/,
  );
  assert.match(
    recovery,
    /const currentAttempt = \(\) =>\s*mounted\.current &&\s*!isSessionInvalidated\(\) &&\s*!deleteFlowActiveRef\.current &&\s*recoveryEpoch === deleteFlowEpochRef\.current &&\s*attempt === recoveryAttemptRef\.current;/,
  );
  assert.match(
    recovery,
    /scheduleConversationTimer\(\s*\(\) =>\s*reject\(new Error\("vaultStatus recovery timeout"\)\),\s*VAULT_STATUS_RECOVERY_TIMEOUT_MS,/,
    "a hung vaultStatus cannot leave recovery pending forever",
  );
  assert.match(
    recovery,
    /const state = \(await Promise\.race\(\[\s*core\.vaultStatus\(\),\s*timeout,\s*\]\)\)\.state;/,
  );
  assert.match(
    recovery,
    /if \(!currentAttempt\(\)\) \{\s*return;\s*\}\s*if \(state === "uninitialized"/,
    "fulfilled status from an old attempt or epoch cannot write UI state",
  );
  assert.match(recovery, /clearTimeout\(timer\)/);
  assert.match(recovery, /recoveryCheckInFlightRef\.current = false/);
  assert.doesNotMatch(
    chats,
    /vaultStateRef|currentVaultState/,
    "the stale render-phase vault status must not authorize recovery",
  );
  assert.doesNotMatch(appTabs, /vaultState=\{/, "old vaultState prop removed");
});

test("only an authoritative unlocked status releases one bootstrap", () => {
  const unlocked = sliceFrom(
    recovery,
    'if (state !== "unlocked")',
    "} catch {",
  );
  const holdClear = unlocked.indexOf(
    "deleteRecoveryPendingRef.current = false",
  );
  const bootstrapCall = unlocked.indexOf("void bootstrap();");
  assert.ok(holdClear >= 0);
  assert.ok(bootstrapCall > holdClear);
  assert.equal(
    recovery.match(/deleteRecoveryPendingRef\.current = false/g)?.length,
    1,
    "only the unlocked branch clears the recovery hold",
  );
  assert.equal(
    recovery.match(/void bootstrap\(\);/g)?.length,
    1,
    "one recovery bootstrap call site",
  );
});

test("terminal statuses stay quiet; unknown statuses show retryable INTERNAL", () => {
  const terminal = sliceFrom(
    recovery,
    'if (state === "uninitialized" || state === "locked")',
    'if (state !== "unlocked")',
  );
  assert.doesNotMatch(terminal, /deleteRecoveryPendingRef\.current = false/);
  assert.doesNotMatch(terminal, /bootstrap\(\)/);
  assert.doesNotMatch(terminal, /recoveryRetryableRef\.current = true/);
  assert.doesNotMatch(terminal, /setErrorCode\("INTERNAL"\)/);
  assert.doesNotMatch(terminal, /setPhase\("error"\)/);
  assert.match(terminal, /setErrorCode\(""\);/);
  assert.match(terminal, /setPhase\("session"\);/);

  const unknown = sliceFrom(
    recovery,
    'if (state !== "unlocked")',
    "deleteRecoveryPendingRef.current = false",
  );
  assert.match(unknown, /recoveryRetryableRef\.current = true/);
  assert.match(unknown, /setErrorCode\("INTERNAL"\);/);
  assert.match(unknown, /setPhase\("error"\);/);
  assert.match(unknown, /return;/);
  assert.doesNotMatch(unknown, /deleteRecoveryPendingRef\.current = false/);
  assert.doesNotMatch(unknown, /bootstrap\(\)/);
});

test("terminal states notify the shell once per epoch without bootstrap", () => {
  assert.match(
    chats,
    /onVaultTerminalState\?: \(state: VaultTerminalState\) => void;/,
  );
  assert.match(
    chats,
    /const onVaultTerminalStateRef = useRef\(onVaultTerminalState\);\s*onVaultTerminalStateRef\.current = onVaultTerminalState;/,
    "inline KeelApp callbacks do not change recovery identity",
  );

  const terminal = sliceFrom(
    recovery,
    'if (state === "uninitialized" || state === "locked")',
    'if (state !== "unlocked")',
  );
  assert.match(
    terminal,
    /if \(notification === null \|\| notification\.epoch !== recoveryEpoch\) \{\s*notification = \{ epoch: recoveryEpoch, states: new Set\(\) \};\s*terminalNotificationRef\.current = notification;/,
  );
  assert.match(
    terminal,
    /if \(!notification\.states\.has\(state\)\) \{\s*notification\.states\.add\(state\);\s*onVaultTerminalStateRef\.current\?\.\(state\);/,
    "each terminal state is notified at most once per epoch",
  );
  assert.doesNotMatch(terminal, /bootstrap\(\)/);

  const retryRecovery = sliceFrom(
    recovery,
    "const retryVaultRecovery = useCallback",
    "useEffect(() => {",
  );
  assert.doesNotMatch(
    retryRecovery,
    /terminalNotificationRef/,
    "manual Retry cannot repeat the same epoch's shell navigation",
  );

  assert.match(
    appTabs,
    /onVaultTerminalState\?: \(state: "uninitialized" \| "locked"\) => void;/,
  );
  assert.match(
    appTabs,
    /onVaultTerminalState=\{onVaultTerminalState\}/,
  );

  const shellTerminal = sliceFrom(
    keelApp,
    "onVaultTerminalState={(state) => {",
    "onLocked={() => {",
  );
  assert.match(
    shellTerminal,
    /if \(state === "uninitialized"\) \{\s*resetAfterErase\(\);\s*return;\s*\}/,
    "uninitialized reuses the existing erase reset and onboarding transition",
  );
  assert.match(
    shellTerminal,
    /dispatch\(\{ type: "status", state: "locked" \}\);\s*void reconcile\(\);/,
    "locked adopts the existing status reduction and authoritative reconcile",
  );
  assert.doesNotMatch(recovery, /onVaultTerminalState\(/);
  assert.match(
    recovery,
    /\[bootstrap, core\],\s*\);/,
    "terminal calls use the latest ref, so the inline shell callback stays out of verify deps",
  );
});

test("rejection and timeout show INTERNAL only for the current attempt", () => {
  const catchBody = sliceFrom(recovery, "} catch {", "} finally {");
  const staleGuard = catchBody.indexOf("if (!currentAttempt())");
  const errorWrite = catchBody.indexOf('setErrorCode("INTERNAL")');
  assert.ok(staleGuard >= 0);
  assert.ok(staleGuard < errorWrite);
  assert.match(catchBody, /recoveryRetryableRef\.current = true/);
  assert.match(catchBody, /setPhase\("error"\);/);
  assert.doesNotMatch(
    catchBody,
    /deleteRecoveryPendingRef\.current = false|bootstrap\(\)/,
  );
  assert.match(
    recovery,
    /lastRecoveryCheckEpochRef\.current = recoveryEpoch/,
    "the failed automatic check is remembered until explicit or event-driven retry",
  );
});

test("manual Retry clears the epoch marker and forces a fresh status check", () => {
  assert.match(
    recovery,
    /const retryVaultRecovery = useCallback\(\(\): boolean => \{/,
  );
  assert.match(
    recovery,
    /if \(!deleteRecoveryPendingRef\.current\) \{\s*return false;\s*\}/,
  );
  assert.match(
    recovery,
    /if \(deleteFlowActiveRef\.current \|\| recoveryCheckInFlightRef\.current\)\s*\{\s*return true;\s*\}/,
  );
  assert.match(recovery, /lastRecoveryCheckEpochRef\.current = null/);
  assert.match(
    recovery,
    /setErrorCode\(""\);\s*setRefreshErrorCode\(""\);\s*setPhase\("session"\);\s*void verifyVaultRecovery\(true\);/,
  );
  const retryCalls =
    chats.match(/if \(retryVaultRecovery\(\)\) \{\s*return;\s*\}/g) ?? [];
  assert.equal(retryCalls.length, 3, "full-page, rate-limit and inline Retry");
  const fullPageRetry = sliceFrom(
    chats,
    "// A vault-status failure keeps the deletion recovery hold;",
    "</button>",
  );
  assert.match(
    fullPageRetry,
    /if \(retryVaultRecovery\(\)\) \{\s*return;\s*\}/,
    "full-page Retry actually invokes recovery and returns",
  );
  const recoveryGuard = fullPageRetry.indexOf("if (retryVaultRecovery())");
  const recoveryReturn = fullPageRetry.indexOf("return;", recoveryGuard);
  const networkBranch = fullPageRetry.indexOf('if (errorCode === "NETWORK")');
  const ordinaryBootstrap = fullPageRetry.lastIndexOf("void bootstrap();");
  assert.ok(recoveryGuard >= 0);
  assert.ok(recoveryReturn > recoveryGuard);
  assert.ok(networkBranch > recoveryReturn);
  assert.ok(ordinaryBootstrap > networkBranch);
  assert.match(
    chats,
    /if \(retryVaultRecovery\(\)\) \{\s*return;\s*\}\s*if \(refreshErrorCode === "NETWORK"\)/,
    "inline recovery Retry also precedes ordinary refresh",
  );
});

test("automatic recovery does not loop and generic network-ready does not reset it", () => {
  assert.match(
    recoveryEffect,
    /if \(lastRecoveryCheckEpochRef\.current === recoveryEpoch\) \{\s*return;\s*\}/,
  );
  assert.match(recoveryEffect, /void verifyVaultRecovery\(\);/);
  assert.doesNotMatch(recoveryEffect, /verifyVaultRecovery\(true\)/);
  assert.doesNotMatch(recovery, /setInterval/);
  assert.doesNotMatch(
    networkReady,
    /retryVaultRecovery|lastRecoveryCheckEpochRef\.current = null/,
    "repeated probe-ready events cannot create a polling loop",
  );
});

test("deferred epoch change gets an automatic recheck after E1 settles", () => {
  assert.match(
    chats,
    /const \[recoveryCheckBusy, setRecoveryCheckBusy\] = useState\(false\)/,
  );
  assert.match(
    recovery,
    /recoveryCheckInFlightRef\.current = true;\s*setRecoveryCheckBusy\(true\)/,
  );
  assert.match(
    recovery,
    /recoveryCheckInFlightRef\.current = false;\s*setRecoveryCheckBusy\(false\)/,
  );
  assert.match(
    recoveryEffect,
    /if \(recoveryCheckBusy\) \{\s*return;\s*\}/,
    "E2 exit while E1 is in flight leaves the latest epoch for the next effect run",
  );
  assert.match(
    recoveryEffect,
    /\}, \[accountDeleteFlowActive, recoveryCheckBusy, verifyVaultRecovery\]\);/,
  );

  const busyGuard = recoveryEffect.indexOf("if (recoveryCheckBusy)");
  const epochRead = recoveryEffect.indexOf(
    "const recoveryEpoch = deleteFlowEpochRef.current",
  );
  const epochSeen = recoveryEffect.indexOf(
    "lastRecoveryCheckEpochRef.current === recoveryEpoch",
  );
  const verifyCall = recoveryEffect.indexOf("void verifyVaultRecovery();");
  assert.ok(busyGuard >= 0);
  assert.ok(epochRead > busyGuard);
  assert.ok(epochSeen > epochRead);
  assert.ok(verifyCall > epochSeen);

  const busyStart = recovery.indexOf("setRecoveryCheckBusy(true)");
  const staleResponse = recovery.indexOf("if (!currentAttempt())");
  const busyFinish = recovery.indexOf("setRecoveryCheckBusy(false)");
  assert.ok(busyStart >= 0);
  assert.ok(staleResponse > busyStart);
  assert.ok(busyFinish > staleResponse);

  const finallyBody = sliceFrom(
    recovery,
    "} finally {",
    "    },\n    [bootstrap, core],",
  );
  assert.doesNotMatch(
    finallyBody,
    /verifyVaultRecovery|bootstrap\(\)/,
    "the old attempt does not recursively schedule itself",
  );
});

test("only real offline-online and hidden-visible transitions force one retry", () => {
  assert.match(onlineRecovery, /const onOffline = \(\) => \{\s*browserOfflineRef\.current = true;/);
  assert.match(
    onlineRecovery,
    /const wasOffline = browserOfflineRef\.current;\s*browserOfflineRef\.current = false;/,
  );
  assert.match(
    onlineRecovery,
    /!wasOffline \|\|\s*!mounted\.current \|\|\s*document\.hidden \|\|\s*!deleteRecoveryPendingRef\.current \|\|\s*!recoveryRetryableRef\.current/,
  );
  assert.match(onlineRecovery, /retryVaultRecovery\(\);/);

  assert.match(
    visibilityRecovery,
    /const wasHidden = documentHiddenRef\.current;\s*documentHiddenRef\.current = document\.hidden;/,
  );
  assert.match(
    visibilityRecovery,
    /if \(deleteRecoveryPendingRef\.current\) \{\s*if \(wasHidden && recoveryRetryableRef\.current\) \{\s*retryVaultRecovery\(\);\s*\}\s*return;\s*\}/,
    "duplicate visible events and terminal locked states do not force retries",
  );
});

test("Settings remount and tab switches cannot clear active deletion flow", () => {
  assert.match(settingsDeleteSignal, /const previousAccountDeletingRef = useRef/);
  assert.match(
    settingsDeleteSignal,
    /if \(previousAccountDeletingRef\.current === accountDeleting\) \{\s*return;\s*\}/,
    "a fresh instance's initial false is not a user cancellation",
  );
  assert.match(
    settingsDeleteSignal,
    /previousAccountDeletingRef\.current = accountDeleting;\s*onAccountDeletingChangeRef\.current\?\.\(accountDeleting\)/,
  );
  assert.doesNotMatch(
    settings,
    /onAccountDeletingChangeRef\.current\?\.\(false\)/,
    "unmount cleanup must not emit an unconditional false",
  );

  assert.equal(openTab.match(/setSettingsKey\(\(key\) => key \+ 1\)/g)?.length, 2);
  assert.equal(openTab.match(/!accountDeleteFlowActive/g)?.length, 2);
  assert.match(
    openTab,
    /tab === "chats" && accountEntry !== null && !accountDeleteFlowActive/,
  );
  assert.match(
    openTab,
    /current\.active === tab &&\s*tab === "settings" &&\s*!accountDeleteFlowActive/,
  );
});

test("ordinary AUTH_FAILED and real INTERNAL handling remain present", () => {
  assert.match(runOnce, /if \(code === "AUTH_FAILED"\)/);
  assert.match(runOnce, /onAuthFailedRef\.current\?\.\(\)/);
  assert.match(runOnce, /setErrorCode\(code \?\? "INTERNAL"\);\s*setPhase\("error"\);/);
  assert.match(bootstrap, /if \(code === "AUTH_FAILED"\)/);
  assert.match(bootstrap, /setErrorCode\(code\);\s*setPhase\("error"\);/);
  assert.match(
    sessionEvent,
    /if \(inDeleteFlow\) \{\s*return;\s*\}\s*void bootstrap\(\);/,
    "outside the deletion flow the existing signed-out bootstrap remains",
  );
});
