// 16 — vault export commands (standalone; keeps the existing vault usable).
//
// Assertions:
//   1. Unlocked, correct password: the mnemonic is 12 words and matches the
//      fixed vector; two calls agree. The wallet key is 64 lowercase hex and
//      two calls agree (and match the repository's known vector for this
//      mnemonic).
//   2. Locked, correct password: the shared kernel's export path derives the
//      key from the supplied password and never reads the session's unlocked
//      state, so both exports succeed while locked. The vault stays locked.
//   3. Wrong password: AUTH_FAILED for both commands, and the error payload
//      carries none of the export material.
//   4. Evidence stores only descriptors (word count, SHA-256, format, codes,
//      timings); it never stores the phrase or the private key. The raw key is
//      compared in memory against the known vector.
//   5. logcat must not contain the password, any mnemonic word, or the private
//      key. The buffer is sanitized before it is saved.
//   6. The vault is left unlocked and Home is reachable.
//
// Never run from `run.sh all`; it needs the fixed-vector vault that
// `00-setup`/15 leave behind. It does not create, change or clear the vault.
import { createHash } from "node:crypto";
import {
  adb,
  alive,
  ensureHome,
  freshProcess,
  invoke,
  log,
  logcatClear,
  reloadPage,
  runScenario,
  saveJson,
  saveText,
  sleep,
  status,
  TEST_MNEMONIC,
  testPassword,
  waitForSelector,
} from "./lib.mjs";

const EVIDENCE_SCENARIO = "export";

// The all-zero-entropy BIP-39 vector ("abandon … about") is the repository's
// independent reference vector; `crates/keel-core/src/keys.rs` pins this
// wallet key for it. It is a public test vector, never a real key.
const KNOWN_WALLET_KEY =
  "1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727";
const KNOWN_WORDS = TEST_MNEMONIC.split(" ");
const UNIQUE_WORDS = [...new Set(KNOWN_WORDS)];

const sha256 = (value) =>
  createHash("sha256").update(value, "utf8").digest("hex");

function mnemonicDescriptor(result) {
  const words = Array.isArray(result?.value?.words) ? result.value.words : null;
  return {
    ok: result?.ok === true,
    wordCount: words ? words.length : null,
    matchesVector: words ? words.join(" ") === TEST_MNEMONIC : false,
    sha256: words ? sha256(words.join(" ")) : null,
  };
}

function walletKeyDescriptor(result, key) {
  return {
    ok: result?.ok === true,
    format: typeof key === "string" && /^[0-9a-f]{64}$/.test(key),
    matchesKnownVector: key === KNOWN_WALLET_KEY,
    sha256: typeof key === "string" ? sha256(key) : null,
  };
}

/** The CommandError payload must not echo any exported material. */
function errorPayloadLeaks(error, extraKey) {
  const text = JSON.stringify(error ?? null);
  const leaked = [
    testPassword(),
    TEST_MNEMONIC,
    ...UNIQUE_WORDS,
    KNOWN_WALLET_KEY,
    extraKey,
  ].filter((needle) => needle && text.includes(needle));
  return leaked.length > 0;
}

async function exportMnemonic(conn, password) {
  return invoke(conn, "vault_export_mnemonic", { password }, 120000);
}

async function exportWalletKey(conn, password) {
  return invoke(conn, "vault_export_wallet_key", { password }, 120000);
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

  // --- precondition: fixed-vector vault exists -------------------------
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
    "vault is unlocked with the fixed vector",
    "unlocked",
    { state: unlocked?.value?.state ?? null },
    unlocked?.ok === true && unlocked.value?.state === "unlocked",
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
  const m2d = mnemonicDescriptor(m2);
  const m2Phrase = Array.isArray(m2?.value?.words)
    ? m2.value.words.join(" ")
    : null;

  step(
    "unlocked: mnemonic export succeeds and matches the fixed vector",
    { ok: true, wordCount: 12, matchesVector: true },
    m1d,
    m1d.ok && m1d.wordCount === 12 && m1d.matchesVector === true,
  );
  step(
    "unlocked: two mnemonic exports agree",
    true,
    { equal: m1Phrase !== null && m1Phrase === m2Phrase, sha256: m2d.sha256 },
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
  const k2d = walletKeyDescriptor(k2, k2Key);

  step(
    "unlocked: wallet key is 64 lowercase hex and matches the known vector",
    { ok: true, format: true, matchesKnownVector: true },
    k1d,
    k1d.ok && k1d.format === true && k1d.matchesKnownVector === true,
  );
  step(
    "unlocked: two wallet-key exports agree",
    true,
    { equal: k1Key !== null && k1Key === k2Key, sha256: k2d.sha256 },
    k1Key !== null && k1Key === k2Key,
  );

  // --- 2. locked, correct password -------------------------------------
  const locked = await invoke(conn, "vault_lock", { reason: "manual" }, 30000);
  const lockedState = await status(conn);
  step(
    "the vault locks before the locked-state exports",
    "locked",
    { state: lockedState?.value?.state ?? null },
    locked?.ok === true &&
      lockedState?.ok === true &&
      lockedState.value?.state === "locked",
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
    { ok: true, wordCount: 12, matchesVector: true },
    mLockedD,
    mLockedD.ok && mLockedD.wordCount === 12 && mLockedD.matchesVector === true,
  );
  step(
    "locked: wallet-key export succeeds and matches the known vector",
    { ok: true, format: true, matchesKnownVector: true },
    kLockedD,
    kLockedD.ok && kLockedD.format === true && kLockedD.matchesKnownVector === true,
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
  after = Date.now();
  const wrongMnemonic = await exportMnemonic(conn, "wrong-pass-16");
  timings.mnemonicWrongPasswordMs = Date.now() - after;
  after = Date.now();
  const wrongKey = await exportWalletKey(conn, "wrong-pass-16");
  timings.walletKeyWrongPasswordMs = Date.now() - after;
  const stateAfterWrong = await status(conn);

  const mnemonicErrorLeak = errorPayloadLeaks(wrongMnemonic?.error, k1Key);
  const keyErrorLeak = errorPayloadLeaks(wrongKey?.error, k1Key);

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
  step(
    "the vault is left unlocked and Home is reachable",
    { state: "unlocked", home: true },
    { state: finalStatus?.value?.state ?? null, home: homeReady === true },
    relogin?.ok === true &&
      finalStatus?.ok === true &&
      finalStatus.value?.state === "unlocked" &&
      homeReady === true,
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
  const secretNeedles = [
    { label: "password", value: testPassword() },
    { label: "mnemonic (full phrase)", value: TEST_MNEMONIC },
    { label: "wallet key (known vector)", value: KNOWN_WALLET_KEY },
    { label: "wallet key (exported)", value: k1Key },
  ];
  const wordNeedles = UNIQUE_WORDS.map((word) => ({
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

  // --- evidence: descriptors only, never plaintext ---------------------
  summary.mnemonicWordCount = m1d.wordCount;
  summary.mnemonicSha256 = m1d.sha256;
  summary.walletKeySha256 = k1d.sha256;
  summary.walletKeyFormat = /^[0-9a-f]{64}$/.test(k1Key ?? "");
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
