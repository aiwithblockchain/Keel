// 16 — vault export commands (standalone; keeps the existing vault usable).
//
// Assertions:
//   1. Unlocked, correct password: the mnemonic is 12 words and two calls
//      agree. The wallet key is 64 lowercase hex and two calls agree.
//   2. Locked, correct password: the shared kernel's export path derives the
//      key from the supplied password and never reads the session's unlocked
//      state, so both exports succeed while locked. The vault stays locked.
//   3. Wrong password: AUTH_FAILED for both commands, and the error payload
//      carries none of the export material.
//   4. Evidence stores only non-secret descriptors (word count, format, codes,
//      timings); it never stores the phrase, its hash or the private key. The
//      exported values are compared only in memory against each other.
//   5. logcat must not contain the password, any mnemonic word, or the private
//      key. The buffer is sanitized before it is saved.
//   6. The vault is left unlocked and Home is reachable.
//
// Never run from `run.sh all`; it needs a per-device vault that
// `00-setup`/15/23 leave behind. It does not create, change or clear the vault.
import { randomBytes } from "node:crypto";
import {
  adb,
  alive,
  backgroundHome,
  ensureHome,
  foreground,
  freshProcess,
  invoke,
  log,
  logcatClear,
  lumaOf,
  reloadPage,
  runScenario,
  saveJson,
  saveScreenshot,
  saveText,
  screenshotError,
  secureWindowInfo,
  sleep,
  status,
  testPassword,
  waitForSelector,
} from "./lib.mjs";

const EVIDENCE_SCENARIO = "export";

function mnemonicDescriptor(result) {
  const words = Array.isArray(result?.value?.words) ? result.value.words : null;
  return {
    ok: result?.ok === true,
    wordCount: words ? words.length : null,
  };
}

function walletKeyDescriptor(result, key) {
  return {
    ok: result?.ok === true,
    format: typeof key === "string" && /^[0-9a-f]{64}$/.test(key),
  };
}

/** The CommandError payload must not echo any exported material. */
function errorPayloadLeaks(error, extraKey, phrase) {
  const text = JSON.stringify(error ?? null);
  const leaked = [testPassword(), phrase, extraKey].filter(
    (needle) => needle && text.includes(needle),
  );
  return leaked.length > 0;
}

async function exportMnemonic(conn, password) {
  return invoke(conn, "vault_export_mnemonic", { password }, 120000);
}

async function exportWalletKey(conn, password) {
  return invoke(conn, "vault_export_wallet_key", { password }, 120000);
}

async function beginExportPreview(conn) {
  return invoke(conn, "vault_secret_preview_begin", null, 30000);
}

async function endExportPreview(conn) {
  return invoke(conn, "vault_secret_preview_end", null, 30000);
}

/**
 * The first launch after an install can expose a visible page a moment before
 * Tauri injects its IPC bridge, so `invoke` can fail transiently. Retry until
 * `vault_status` answers (the UI is already on the lock screen by then).
 */
async function statusReady(conn, timeoutMs = 30000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    last = await status(conn).catch(() => null);
    if (last?.ok === true) return last;
    await sleep(200);
  }
  return last;
}

/**
 * Keep only logcat lines emitted by `pid`. logcat's default format puts the
 * pid in the third column (after the timestamp).
 */
function logLinesForPid(raw, pid) {
  return raw
    .split("\n")
    .filter((line) => {
      const parts = line.trim().split(/\s+/);
      return parts.length >= 3 && (parts[2] === pid || parts[3] === pid);
    })
    .join("\n");
}

await runScenario(EVIDENCE_SCENARIO, async ({ dir, summary, step, device }) => {
  const startedAt = Date.now();
  const timings = {};
  log(`device ${device.serial} ${device.model} API ${device.sdk}`);
  logcatClear();

  // --- precondition: per-device vault exists ---------------------------
  let conn = await freshProcess();
  const initial = await statusReady(conn);
  step(
    "precondition: a vault exists (never created by this scenario)",
    { state: "locked or unlocked" },
    { state: initial?.value?.state ?? null },
    initial?.ok === true && initial.value?.state !== "uninitialized",
  );

  const ensured = await ensureHome(conn);
  conn = ensured.conn;
  const unlocked = await statusReady(conn);
  step(
    "vault is unlocked with the injected test password",
    "unlocked",
    { state: unlocked?.value?.state ?? null },
    unlocked?.ok === true && unlocked.value?.state === "unlocked",
  );

  // --- 0. fail-closed without an export preview ------------------------
  const noPreviewMnemonic = await exportMnemonic(conn, testPassword());
  const noPreviewKey = await exportWalletKey(conn, testPassword());
  step(
    "export without an active preview fails closed with FORBIDDEN",
    { mnemonic: "FORBIDDEN", walletKey: "FORBIDDEN" },
    {
      mnemonic: noPreviewMnemonic?.error?.code ?? null,
      walletKey: noPreviewKey?.error?.code ?? null,
    },
    noPreviewMnemonic?.ok === false &&
      noPreviewMnemonic?.error?.code === "FORBIDDEN" &&
      noPreviewKey?.ok === false &&
      noPreviewKey?.error?.code === "FORBIDDEN",
  );

  // --- 0b. preview begin raises FLAG_SECURE and survives background -----
  const begun = await beginExportPreview(conn);
  await sleep(300);
  const revealSecure = secureWindowInfo();
  saveText(dir, "dumpsys-window-export-reveal.txt", revealSecure.dump);
  const revealPng = saveScreenshot(dir, "export-reveal.png", { strict: false });
  let revealLuma = null;
  if (revealPng) {
    try {
      revealLuma = lumaOf(revealPng);
    } catch (error) {
      revealLuma = { error: String(error) };
    }
  }
  const revealBlocked =
    revealPng === null ||
    (typeof revealLuma?.meanLuma === "number" && revealLuma.meanLuma < 16) ||
    (typeof revealLuma?.blackRatio === "number" && revealLuma.blackRatio > 0.95);
  step(
    "preview begin succeeds and FLAG_SECURE is set on the Keel window",
    { beginOk: true, secure: true },
    {
      beginOk: begun?.ok === true,
      secure: revealSecure.secure,
      windowLine: revealSecure.windowLine,
    },
    begun?.ok === true && revealSecure.secure === true,
  );
  step(
    "screencap during the export preview is black or refused (no plaintext leak)",
    { blocked: true },
    {
      blocked: revealBlocked,
      png: revealPng,
      luma: revealLuma,
      screenshotError: screenshotError() ?? null,
    },
    revealBlocked,
  );

  backgroundHome();
  await sleep(1200);
  const bgSecure = secureWindowInfo();
  await foreground();
  await sleep(500);
  const fgSecure = secureWindowInfo();
  saveText(dir, "dumpsys-window-export-background.txt", bgSecure.dump);
  saveText(dir, "dumpsys-window-export-foreground.txt", fgSecure.dump);
  step(
    "FLAG_SECURE stays set across background/recents and foreground",
    { background: true, foreground: true },
    { background: bgSecure.secure, foreground: fgSecure.secure },
    bgSecure.secure === true && fgSecure.secure === true,
  );

  // --- 1. unlocked, correct password -----------------------------------
  let after = Date.now();
  const m1 = await exportMnemonic(conn, testPassword());
  timings.mnemonicUnlocked1Ms = Date.now() - after;
  const m1d = mnemonicDescriptor(m1);
  const m1Phrase = Array.isArray(m1?.value?.words)
    ? m1.value.words.join(" ")
    : null;

  after = Date.now();
  const m2 = await exportMnemonic(conn, testPassword());
  timings.mnemonicUnlocked2Ms = Date.now() - after;
  const m2Phrase = Array.isArray(m2?.value?.words)
    ? m2.value.words.join(" ")
    : null;

  step(
    "unlocked: mnemonic export succeeds with 12 words",
    { ok: true, wordCount: 12 },
    m1d,
    m1d.ok && m1d.wordCount === 12,
  );
  step(
    "unlocked: two mnemonic exports agree",
    { equal: true },
    { equal: m1Phrase !== null && m1Phrase === m2Phrase },
    m1Phrase !== null && m1Phrase === m2Phrase,
  );

  after = Date.now();
  const k1 = await exportWalletKey(conn, testPassword());
  timings.walletKeyUnlocked1Ms = Date.now() - after;
  const k1Key = typeof k1?.value?.privateKey === "string" ? k1.value.privateKey : null;
  const k1d = walletKeyDescriptor(k1, k1Key);

  after = Date.now();
  const k2 = await exportWalletKey(conn, testPassword());
  timings.walletKeyUnlocked2Ms = Date.now() - after;
  const k2Key = typeof k2?.value?.privateKey === "string" ? k2.value.privateKey : null;

  step(
    "unlocked: wallet key is 64 lowercase hex",
    { ok: true, format: true },
    k1d,
    k1d.ok && k1d.format === true,
  );
  step(
    "unlocked: two wallet-key exports agree",
    { equal: true },
    { equal: k1Key !== null && k1Key === k2Key },
    k1Key !== null && k1Key === k2Key,
  );

  // --- 1b. explicit preview end clears the flag -------------------------
  const endedUnlocked = await endExportPreview(conn);
  await sleep(300);
  const afterEndSecure = secureWindowInfo();
  step(
    "explicit preview end clears FLAG_SECURE when no other reason holds",
    { endOk: true, secure: false },
    { endOk: endedUnlocked?.ok === true, secure: afterEndSecure.secure },
    endedUnlocked?.ok === true && afterEndSecure.secure === false,
  );

  // --- 2. lock clears previews but locked_secure keeps FLAG_SECURE ------
  const reBegun = await beginExportPreview(conn);
  const locked = await invoke(conn, "vault_lock", { reason: "manual" }, 30000);
  const lockedState = await status(conn);
  const lockedSecure = secureWindowInfo();
  const afterLockExport = await exportMnemonic(conn, testPassword());
  saveText(dir, "dumpsys-window-export-locked.txt", lockedSecure.dump);
  step(
    "the vault locks before the locked-state exports",
    "locked",
    { state: lockedState?.value?.state ?? null },
    reBegun?.ok === true &&
      locked?.ok === true &&
      lockedState?.ok === true &&
      lockedState.value?.state === "locked",
  );
  step(
    "lock clears the preview reason but locked_secure keeps FLAG_SECURE",
    { secure: true, exportWithoutPreview: "FORBIDDEN" },
    {
      secure: lockedSecure.secure,
      exportWithoutPreview: afterLockExport?.error?.code ?? null,
    },
    lockedSecure.secure === true &&
      afterLockExport?.ok === false &&
      afterLockExport?.error?.code === "FORBIDDEN",
  );

  const lockedBegun = await beginExportPreview(conn);
  step(
    "preview begin succeeds while locked",
    true,
    { ok: lockedBegun?.ok === true },
    lockedBegun?.ok === true,
  );

  after = Date.now();
  const mLocked = await exportMnemonic(conn, testPassword());
  timings.mnemonicLockedMs = Date.now() - after;
  const mLockedD = mnemonicDescriptor(mLocked);
  const mLockedPhrase = Array.isArray(mLocked?.value?.words)
    ? mLocked.value.words.join(" ")
    : null;

  after = Date.now();
  const kLocked = await exportWalletKey(conn, testPassword());
  timings.walletKeyLockedMs = Date.now() - after;
  const kLockedKey =
    typeof kLocked?.value?.privateKey === "string" ? kLocked.value.privateKey : null;
  const kLockedD = walletKeyDescriptor(kLocked, kLockedKey);

  const stateAfterLockedExports = await status(conn);

  step(
    "locked: mnemonic export succeeds with the correct password",
    { ok: true, wordCount: 12 },
    mLockedD,
    mLockedD.ok && mLockedD.wordCount === 12,
  );
  step(
    "locked: wallet-key export succeeds with 64 lowercase hex",
    { ok: true, format: true },
    kLockedD,
    kLockedD.ok && kLockedD.format === true,
  );
  step(
    "export does not depend on session unlock (kernel semantic)",
    {
      requiresUnlock: false,
      stateAfter: "locked",
      mnemonicMatchesUnlocked: true,
      keyMatchesUnlocked: true,
    },
    {
      requiresUnlock: false,
      stateAfter: stateAfterLockedExports?.value?.state ?? null,
      mnemonicMatchesUnlocked: mLockedPhrase === m1Phrase,
      keyMatchesUnlocked: kLockedKey === k1Key,
    },
    stateAfterLockedExports?.value?.state === "locked" &&
      mLockedPhrase === m1Phrase &&
      kLockedKey === k1Key,
  );

  // --- 3. wrong password ------------------------------------------------
  let wrongPassword = randomBytes(18).toString("hex");
  while (wrongPassword === testPassword()) wrongPassword = randomBytes(18).toString("hex");
  after = Date.now();
  const wrongMnemonic = await exportMnemonic(conn, wrongPassword);
  timings.mnemonicWrongPasswordMs = Date.now() - after;
  after = Date.now();
  const wrongKey = await exportWalletKey(conn, wrongPassword);
  timings.walletKeyWrongPasswordMs = Date.now() - after;
  const stateAfterWrong = await status(conn);

  const mnemonicErrorLeak = errorPayloadLeaks(wrongMnemonic?.error, k1Key, m1Phrase);
  const keyErrorLeak = errorPayloadLeaks(wrongKey?.error, k1Key, m1Phrase);

  step(
    "wrong password: mnemonic export fails with AUTH_FAILED and no content",
    { ok: false, code: "AUTH_FAILED", payloadLeak: false },
    {
      ok: wrongMnemonic?.ok === true,
      code: wrongMnemonic?.error?.code ?? null,
      payloadLeak: mnemonicErrorLeak,
    },
    wrongMnemonic?.ok === false &&
      wrongMnemonic?.error?.code === "AUTH_FAILED" &&
      mnemonicErrorLeak === false,
  );
  step(
    "wrong password: wallet-key export fails with AUTH_FAILED and no content",
    { ok: false, code: "AUTH_FAILED", payloadLeak: false },
    {
      ok: wrongKey?.ok === true,
      code: wrongKey?.error?.code ?? null,
      payloadLeak: keyErrorLeak,
    },
    wrongKey?.ok === false &&
      wrongKey?.error?.code === "AUTH_FAILED" &&
      keyErrorLeak === false,
  );
  step(
    "wrong password leaves the vault locked",
    "locked",
    { state: stateAfterWrong?.value?.state ?? null },
    stateAfterWrong?.ok === true && stateAfterWrong.value?.state === "locked",
  );

  const endedLocked = await endExportPreview(conn);
  await sleep(300);
  const afterLockedEndSecure = secureWindowInfo();
  step(
    "preview end while locked keeps FLAG_SECURE through locked_secure",
    { endOk: true, secure: true },
    { endOk: endedLocked?.ok === true, secure: afterLockedEndSecure.secure },
    endedLocked?.ok === true && afterLockedEndSecure.secure === true,
  );

  // --- 4. restore the usable unlocked state on Home ---------------------
  const relogin = await invoke(
    conn,
    "vault_unlock",
    { password: testPassword() },
    120000,
  );
  const next = await reloadPage(conn);
  const homeReady = await waitForSelector(next, ".chats, .home-placeholder", 60000);
  const finalStatus = await statusReady(next);
  const afterUnlockSecure = secureWindowInfo();
  step(
    "the vault is left unlocked and Home is reachable",
    { state: "unlocked", home: true },
    { state: finalStatus?.value?.state ?? null, home: homeReady === true },
    relogin?.ok === true &&
      finalStatus?.ok === true &&
      finalStatus.value?.state === "unlocked" &&
      homeReady === true,
  );
  step(
    "FLAG_SECURE clears after unlock when no preview reason remains",
    { secure: false },
    { secure: afterUnlockSecure.secure },
    afterUnlockSecure.secure === false,
  );

  // --- 5. no plaintext credentials in logcat ---------------------------
  // Whole-buffer checks cover values that cannot occur incidentally elsewhere
  // (the password, the full phrase, the private key). The per-word mnemonic
  // check is scoped to the app process because unrelated system log lines can
  // contain an ordinary English mnemonic word (observed: a telephony line with
  // "about"); only the app's own output can carry an export leak.
  let raw = "";
  let logcatError = null;
  try {
    raw = adb("logcat", "-d");
  } catch (error) {
    logcatError = String(error);
  }
  const appPid = alive();
  const appLog = appPid ? logLinesForPid(raw, appPid) : null;
  const actualUniqueWords = [...new Set((m1Phrase ?? "").split(" ").filter(Boolean))];
  const secretNeedles = [
    { label: "password", value: testPassword() },
    { label: "mnemonic (full phrase)", value: m1Phrase },
    { label: "wallet key (exported)", value: k1Key },
  ];
  const wordNeedles = actualUniqueWords.map((word) => ({
    label: "mnemonic word (app process)",
    value: word,
  }));

  const fullBufferLeaks = [
    ...new Set(
      secretNeedles
        .filter((needle) => needle.value && raw.includes(needle.value))
        .map((needle) => needle.label),
    ),
  ];
  const appLeaks = appLog === null
    ? ["app process id unavailable"]
    : [
        ...new Set(
          [...secretNeedles, ...wordNeedles]
            .filter((needle) => needle.value && appLog.includes(needle.value))
            .map((needle) => needle.label),
        ),
      ];
  const systemWordMatches = wordNeedles.filter(
    (needle) => raw.includes(needle.value) && !appLog?.includes(needle.value),
  ).length;

  if (!logcatError) {
    let sanitized = raw;
    for (const needle of [...secretNeedles, ...wordNeedles]) {
      if (needle.value) sanitized = sanitized.replaceAll(needle.value, "[REDACTED]");
    }
    saveText(dir, "logcat-sanitized.txt", sanitized);
  }
  step(
    "app logcat has no password, mnemonic word or private key; full buffer has no secret value",
    { appLeaks: [], fullBufferLeaks: [] },
    { appPid: appPid || null, appLeaks, fullBufferLeaks, systemWordMatches },
    logcatError === null && appLeaks.length === 0 && fullBufferLeaks.length === 0,
  );

  // --- evidence: descriptors only, never plaintext or secret-derived hashes
  summary.mnemonicWordCount = m1d.wordCount;
  summary.walletKeyFormat = k1d.format === true;
  summary.walletKeyDeterministic = k1Key !== null && k1Key === k2Key;
  summary.wrongPassword = {
    mnemonicCode: wrongMnemonic?.error?.code ?? null,
    walletKeyCode: wrongKey?.error?.code ?? null,
    payloadLeak: mnemonicErrorLeak || keyErrorLeak,
  };
  summary.lockedExport = {
    requiresUnlock: false,
    note: "export self-verifies the password; the kernel reads no unlocked session state",
  };
  timings.totalMs = Date.now() - startedAt;
  summary.timings = timings;

  saveJson(dir, "export.json", {
    mnemonic: m1d,
    mnemonicDeterministic: m1Phrase === m2Phrase,
    walletKey: k1d,
    walletKeyDeterministic: k1Key === k2Key,
    lockedExport: summary.lockedExport,
    wrongPassword: summary.wrongPassword,
    timings,
  });

  // Leave the shared logcat.txt free of secrets: runScenario writes its own
  // tail after this function returns.
  logcatClear();
});
