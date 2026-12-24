import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const read = (relativePath: string) =>
  readFileSync(new URL(relativePath, import.meta.url), "utf8");

const ledgerHeader = read("../src-tauri/gen/apple/Shared/AppBadgeLedger.h");
const ledgerSource = read("../src-tauri/gen/apple/Shared/AppBadgeLedger.m");
const displayHeader = read(
  "../src-tauri/gen/apple/Sources/keel-ios/AppBadgeDisplayReset.h",
);
const displaySource = read(
  "../src-tauri/gen/apple/Sources/keel-ios/AppBadgeDisplayReset.m",
);
const notificationService = read(
  "../src-tauri/gen/apple/NotificationService/NotificationService.m",
);
const projectYml = read("../src-tauri/gen/apple/project.yml");
const appInfo = read("../src-tauri/gen/apple/keel-ios_iOS/Info.plist");
const appEntitlements = read(
  "../src-tauri/gen/apple/keel-ios_iOS/keel-ios_iOS.entitlements",
);
const extensionInfo = read("../src-tauri/gen/apple/NotificationService/Info.plist");
const extensionEntitlements = read(
  "../src-tauri/gen/apple/NotificationService/NotificationService.entitlements",
);
const appPrivacy = read(
  "../src-tauri/gen/apple/keel-ios_iOS/PrivacyInfo.xcprivacy",
);
const extensionPrivacy = read(
  "../src-tauri/gen/apple/NotificationService/PrivacyInfo.xcprivacy",
);
const pbxproj = read(
  "../src-tauri/gen/apple/keel-ios.xcodeproj/project.pbxproj",
);
const buildNumberScript = read("../scripts/ios-build-number.sh");
const archiveScript = read("../scripts/ios-archive.sh");
const simPackageScript = read("../scripts/ios-sim-package.sh");

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

function sliceBetween(
  source: string,
  startMarker: string,
  endMarker: string,
): string {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

const ledgerCode = stripComments(ledgerSource);
const displayCode = stripComments(displaySource);
const notificationCode = stripComments(notificationService);

test("shared ledger rejects tombstone and shared pending before reading ledger", () => {
  assert.match(ledgerCode, /keel-app-badge\.tombstone/);
  assert.match(ledgerCode, /keel-app-badge\.pending/);
  const process = sliceBetween(
    ledgerCode,
    "static KeelAppBadgeNSEOutcome KeelBadgeProcessNotificationLocked",
    "static BOOL KeelBadgeArmLocked",
  );
  const markerCheck = process.indexOf("KeelBadgeMarkersBlockLocked");
  const ledgerRead = process.indexOf("KeelBadgeReadLedgerLocked");
  assert.ok(markerCheck >= 0 && ledgerRead > markerCheck);
  assert.match(process, /model\.lastAuthorityAt == 0/);

  const markers = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeMarkersBlockLocked",
    "static BOOL KeelBadgeWriteMarkerLocked",
  );
  assert.match(markers, /kKeelBadgeTombstoneFileName/);
  assert.match(markers, /kKeelBadgePendingFileName/);
  assert.match(markers, /KeelBadgeMarkerBlocks\([\s\S]*?@"tombstone"/);
  assert.match(markers, /KeelBadgeMarkerBlocks\([\s\S]*?@"pending"/);
});

test("marker existence, unreadability, and corruption all fail closed", () => {
  const marker = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeMarkerBlocks",
    "static BOOL KeelBadgeMarkersBlockLocked",
  );
  assert.match(marker, /KeelAppBadgeFaultReadMarkers/);
  assert.match(marker, /KeelBadgeReadRegularFile[\s\S]*?return YES;/);
  assert.match(marker, /if \(!exists\) \{\s*return NO;\s*\}/);
  assert.match(marker, /data\.length == 0[\s\S]*?return YES;/);
  assert.match(marker, /isKindOfClass:\[NSDictionary class\][\s\S]*?return YES;/);
  assert.match(marker, /schemaVersion[\s\S]*?return YES;/);
  assert.match(marker, /expectedKind[\s\S]*?return YES;/);
  assert.match(marker, /return YES;\s*\}\s*$/);
});

test("NSE increment is active/lastAuthorityAt/overflow/ring bounded", () => {
  const process = sliceBetween(
    ledgerCode,
    "static KeelAppBadgeNSEOutcome KeelBadgeProcessNotificationLocked",
    "static BOOL KeelBadgeArmLocked",
  );
  assert.match(process, /if \(model\.active\)/);
  assert.match(process, /alreadySeen/);
  assert.match(process, /model\.current >= kKeelBadgeMaxSafeInteger/);
  assert.match(process, /model\.current \+= 1/);
  assert.match(process, /seen\.count > kKeelBadgeMaxSeen/);
  assert.match(process, /removeObjectsInRange:NSMakeRange\(0, seen\.count - kKeelBadgeMaxSeen\)/);
  assert.ok(
    process.indexOf("KeelBadgeWriteLedgerLocked") <
      process.indexOf("applyBadge(model.current)"),
  );
  assert.match(ledgerHeader, /KeelAppBadgeApplyBlock/);
  assert.match(ledgerHeader, /block runs while the cross-process badge/);
  assert.match(ledgerHeader, /lock is still held/);
  assert.match(ledgerCode, /static const NSUInteger kKeelBadgeMaxSeen = 128;/);
  assert.match(ledgerCode, /static const uint64_t kKeelBadgeMaxSafeInteger = 9007199254740991ULL;/);
});

test("ledger validation rejects malformed schema and unknown fields", () => {
  const parse = sliceBetween(
    ledgerCode,
    "static KeelBadgeLedgerModel *KeelBadgeParseLedgerData",
    "static NSData *KeelBadgeSerializeLedger",
  );
  for (const key of [
    "schemaVersion",
    "active",
    "current",
    "seenMid",
    "lastAuthorityAt",
  ]) {
    assert.match(parse, new RegExp(`@"${key}"`));
  }
  assert.match(parse, /isSubsetOfSet:allowedKeys/);
  assert.match(parse, /kKeelBadgeSchemaVersion/);
  assert.match(parse, /KeelBadgeIsBooleanNumber/);
  assert.match(parse, /KeelBadgeReadSafeInteger/);
  assert.match(parse, /seenArray\.count > kKeelBadgeMaxSeen/);
  assert.match(parse, /KeelBadgeIsCanonicalMid/);
  assert.match(ledgerCode, /mid\.length != 22/);
  assert.match(ledgerCode, /strlen\(bytes\) != 22/);
});

test("atomic write order sets attributes, fsyncs, renames, and fsyncs dir", () => {
  const write = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeAtomicWrite",
    "static BOOL KeelBadgeRemoveFile",
  );
  assert.match(write, /O_CREAT \| O_EXCL \| O_CLOEXEC, 0600/);
  assert.match(write, /fchmod\(fd, 0600\)/);
  assert.match(write, /\.tmp-%d-%llu/);
  const attrs = write.indexOf("KeelBadgeSetProtectedAttributes(tempPath)");
  const fsyncFile = write.indexOf("fsync(fd)");
  const renameCall = write.indexOf("rename(tempPath");
  const fsyncDir = write.indexOf("KeelBadgeFsyncDirectory(dirPath)");
  assert.ok(attrs >= 0 && fsyncFile > attrs && renameCall > fsyncFile && fsyncDir > renameCall);

  const attrsFn = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeSetProtectedAttributes",
    "static void KeelBadgeCleanupStaleTempsLocked",
  );
  assert.match(attrsFn, /NSFileProtectionCompleteUntilFirstUserAuthentication/);
  assert.match(attrsFn, /NSURLFileProtectionKey/);
  assert.match(attrsFn, /NSURLIsExcludedFromBackupKey/);
});

test("cross-process lock is non-blocking with finite timeout and stale-temp PID/age guards", () => {
  const lock = sliceBetween(
    ledgerCode,
    "static int KeelBadgeAcquireFileLock",
    "static void KeelBadgeReleaseFileLock",
  );
  assert.match(lock, /O_CREAT \| O_RDWR \| O_CLOEXEC, 0600/);
  assert.match(lock, /flock\(fd, LOCK_EX \| LOCK_NB\)/);
  assert.doesNotMatch(lock, /flock\(fd, LOCK_EX\)/);
  assert.match(lock, /kKeelBadgeLockTimeout/);
  assert.match(lock, /usleep\(20 \* 1000\)/);
  assert.match(lock, /elapsed >= kKeelBadgeLockTimeout/);
  assert.match(lock, /KeelBadgeSetProtectedAttributes\(lockPath\)/);

  const cleanup = sliceBetween(
    ledgerCode,
    "static void KeelBadgeCleanupStaleTempsLocked",
    "static int KeelBadgeAcquireFileLock",
  );
  assert.match(cleanup, /kKeelBadgeTempMaxAge/);
  assert.match(cleanup, /kill\(pid, 0\)/);
  assert.match(cleanup, /errno == EPERM/);
  assert.match(cleanup, /errno == ESRCH/);
  assert.match(cleanup, /unlink\(tempPath/);
});

test("F1 reset writes shared pending first, then tombstone, ledger, and clears only after ledger_ok", () => {
  const reset = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeResetLocked",
    "static BOOL KeelBadgeBeginAccountDeleteLocked",
  );
  const pendingWrite = reset.indexOf(
    'KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgePendingFileName, @"pending"',
  );
  const tombstoneWrite = reset.indexOf(
    'KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgeTombstoneFileName, @"tombstone"',
  );
  const ledgerWrite = reset.indexOf("KeelBadgeWriteLedgerLocked");
  const tombstoneRemove = reset.indexOf("KeelAppBadgeFaultRemoveTombstone");
  const pendingRemove = reset.indexOf("KeelAppBadgeFaultRemoveSharedPending");
  assert.ok(
    pendingWrite >= 0 &&
      tombstoneWrite > pendingWrite &&
      ledgerWrite > tombstoneWrite &&
      tombstoneRemove > ledgerWrite &&
      pendingRemove > tombstoneRemove,
  );
  assert.match(reset, /KeelBadgeWriteLedgerLocked\(dirPath, KeelBadgeEmptyLedger\(\), faults\)/);
  assert.match(reset, /if \(!pendingOk\)[\s\S]*?return NO;/);
  assert.match(reset, /if \(!tombstoneOk\)[\s\S]*?return NO;/);
  assert.match(reset, /if \(!KeelBadgeRemoveFile\([\s\S]*?kKeelBadgeTombstoneFileName[\s\S]*?return NO;/);
  assert.match(reset, /if \(!KeelBadgeRemoveFile\([\s\S]*?kKeelBadgePendingFileName[\s\S]*?return NO;/);
});

test("F1 tombstone write failure keeps shared pending visible and NSE fail-closed", () => {
  const reset = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeResetLocked",
    "static BOOL KeelBadgeBeginAccountDeleteLocked",
  );
  const tombstoneFailure = sliceBetween(
    reset,
    "if (!tombstoneOk)",
    "KeelBadgeWriteLedgerLocked",
  );
  assert.match(tombstoneFailure, /KeelBadgeDisableLedgerLocked/);
  assert.match(tombstoneFailure, /return NO;/);
  assert.doesNotMatch(tombstoneFailure, /kKeelBadgePendingFileName/);

  const process = sliceBetween(
    ledgerCode,
    "static KeelAppBadgeNSEOutcome KeelBadgeProcessNotificationLocked",
    "static BOOL KeelBadgeArmLocked",
  );
  const failClosed = process.indexOf("KeelBadgeMarkersBlockLocked");
  const readLedger = process.indexOf("KeelBadgeReadLedgerLocked");
  const applyBadge = process.indexOf("applyBadge(model.current)");
  assert.ok(failClosed >= 0 && readLedger > failClosed && applyBadge > readLedger);
  assert.match(process, /KeelBadgeMarkersBlockLocked\(dirPath, faults\)\) \{\s*return KeelAppBadgeNSEOutcomeFailClosed;/);
});

test("V5-N1 pending failure fallback still writes tombstone and disables old ledger", () => {
  const reset = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeResetLocked",
    "static BOOL KeelBadgeBeginAccountDeleteLocked",
  );
  const pendingFailure = sliceBetween(
    reset,
    "if (!pendingOk)",
    "BOOL tombstoneOk",
  );
  assert.match(pendingFailure, /kKeelBadgeTombstoneFileName/);
  assert.match(pendingFailure, /KeelBadgeDisableLedgerLocked/);
  assert.match(pendingFailure, /return NO;/);

  const tombstoneFailure = sliceBetween(
    reset,
    "if (!tombstoneOk)",
    "KeelBadgeWriteLedgerLocked",
  );
  assert.match(tombstoneFailure, /KeelBadgeDisableLedgerLocked/);
  assert.match(tombstoneFailure, /return NO;/);

  const disable = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeDisableLedgerLocked",
    "static BOOL KeelBadgeResetLocked",
  );
  assert.match(disable, /KeelBadgeWriteLedgerLocked\(dirPath, KeelBadgeEmptyLedger\(\), faults\)/);
  assert.match(disable, /unlink\(ledgerPath\.fileSystemRepresentation\)/);

  const tombstoneAndBump = sliceBetween(
    ledgerCode,
    "static void KeelBadgeWriteTombstoneAndBumpLocked",
    "static BOOL KeelBadgeCleanupOrphansLocked",
  );
  assert.match(tombstoneAndBump, /KeelBadgeBumpGenerationLocked\(\)/);
  assert.ok(
    tombstoneAndBump.indexOf("kKeelBadgePendingFileName") <
      tombstoneAndBump.indexOf("kKeelBadgeTombstoneFileName"),
  );
  assert.match(tombstoneAndBump, /if \(!pendingOk\)[\s\S]*?KeelBadgeDisableLedgerLocked/);
  assert.match(tombstoneAndBump, /if \(!tombstoneOk\)[\s\S]*?KeelBadgeDisableLedgerLocked/);

  for (const fault of [
    "KeelAppBadgeFaultWriteSharedPending",
    "KeelAppBadgeFaultWriteTombstone",
    "KeelAppBadgeFaultWriteLedger",
    "KeelAppBadgeFaultRemoveTombstone",
    "KeelAppBadgeFaultRemoveSharedPending",
    "KeelAppBadgeFaultRemoveLedger",
    "KeelAppBadgeFaultReadLedger",
    "KeelAppBadgeFaultReadMarkers",
    "KeelAppBadgeFaultLockTimeout",
  ]) {
    assert.match(ledgerHeader, new RegExp(fault));
  }
});

test("V5-N2 orphan cleanup retries full reset when ledger is still active or invalid", () => {
  const cleanup = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeCleanupOrphansLocked",
    "static BOOL KeelBadgeMarkInactiveLocked",
  );
  assert.match(cleanup, /!model\.active && model\.current == 0 && model\.lastAuthorityAt == 0/);
  assert.match(cleanup, /model\.seenMid\.count == 0/);
  assert.match(cleanup, /if \(!inactiveEmpty\)[\s\S]*?KeelBadgeResetLocked\(dirPath, faults, YES\)/);
  assert.match(cleanup, /kKeelBadgeTombstoneFileName/);
  assert.match(cleanup, /kKeelBadgePendingFileName/);
  assert.match(cleanup, /KeelAppBadgeFaultRemoveTombstone/);
  assert.match(cleanup, /KeelAppBadgeFaultRemoveSharedPending/);
});

test("generation sentinel, arm gating, and markInactive/calibrate fail-closed behavior", () => {
  assert.match(ledgerCode, /gKeelBadgeAuthorityGeneration = 1/);
  assert.match(ledgerCode, /gKeelBadgeArmedGeneration = 0/);
  const bump = sliceBetween(
    ledgerCode,
    "static void KeelBadgeBumpGenerationLocked",
    "static BOOL KeelBadgeFsyncDirectory",
  );
  assert.match(bump, /atomic_store\(&gKeelBadgeArmedGeneration, 0\)/);
  const arm = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeArmLocked",
    "static BOOL KeelBadgeReadCurrentLocked",
  );
  assert.match(arm, /KeelBadgeMarkersBlockLocked/);
  assert.match(arm, /generation == 0/);
  assert.match(arm, /generation != atomic_load\(&gKeelBadgeAuthorityGeneration\)/);
  assert.match(arm, /atomic_store\(&gKeelBadgeArmedGeneration, 0\)/);
  assert.match(arm, /atomic_store\(&gKeelBadgeArmedGeneration, generation\)/);
  assert.match(ledgerHeader, /keel_app_badge_armed_generation/);
  assert.match(ledgerCode, /uint64_t keel_app_badge_armed_generation\(void\)/);

  const calibrate = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeCalibrateLocked",
    "static KeelAppBadgeNSEOutcome KeelBadgeProcessNotificationLocked",
  );
  assert.match(calibrate, /KeelBadgeMarkersBlockLocked/);
  assert.match(
    calibrate,
    /armedGeneration == 0 \|\| generation != authorityGeneration \|\| generation != armedGeneration/,
  );
  assert.match(calibrate, /model\.active = YES/);
  assert.match(calibrate, /model\.current = \(uint64_t\)count/);
  assert.match(calibrate, /model\.lastAuthorityAt = now/);
  assert.doesNotMatch(calibrate, /model\.seenMid\s*=\s*@\[\]/);

  const inactive = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeMarkInactiveLocked",
    "static BOOL KeelBadgeCalibrateLocked",
  );
  assert.match(inactive, /KeelBadgeMarkersBlockLocked/);
  assert.match(inactive, /model\.active = NO/);
  assert.doesNotMatch(inactive, /model\.current\s*=/);
  assert.doesNotMatch(inactive, /model\.lastAuthorityAt\s*=/);
  assert.doesNotMatch(inactive, /model\.seenMid\s*=/);

  const sharedPending = sliceBetween(
    ledgerCode,
    "static BOOL KeelBadgeSetSharedPendingLocked",
    "static NSUInteger KeelBadgeCurrentFaults",
  );
  assert.match(sharedPending, /if \(model == nil\)[\s\S]*?return NO;/);
  assert.match(
    sharedPending,
    /model\.active \|\| model\.current != 0 \|\| model\.lastAuthorityAt != 0 \|\| model\.seenMid\.count != 0/,
  );
});

test("F2 display reset sets pending before setBadgeCount and retains pending on error", () => {
  assert.doesNotMatch(ledgerHeader + displayHeader + ledgerSource + displaySource, /display_ok/);
  const apply = sliceBetween(
    displayCode,
    "static void KeelDisplayApplyBadgeZero",
    "KeelAppBadgeDisplayState keel_app_badge_display_reset_initiate",
  );
  assert.match(apply, /setBadgeCount:0/);
  assert.match(apply, /withCompletionHandler:\^\(NSError \*error\)/);
  assert.match(apply, /if \(error == nil\)[\s\S]*?atomic_store\(&gKeelDisplayResetPending, NO\)/);
  assert.match(apply, /else \{[\s\S]*?KeelAppBadgeDisplayStateFailed/);
  assert.match(apply, /applicationIconBadgeNumber = 0/);
  assert.match(apply, /applicationIconBadgeNumber == 0[\s\S]*?gKeelDisplayResetPending, NO/);
  assert.match(apply, /KeelAppBadgeDisplayFaultSetBadgeError/);
  assert.match(apply, /KeelAppBadgeDisplayFaultReadbackMismatch/);

  const initiate = sliceBetween(
    displayCode,
    "KeelAppBadgeDisplayState keel_app_badge_display_reset_initiate",
    "KeelAppBadgeDisplayState keel_app_badge_display_reset_retry_icon_only",
  );
  const pendingSet = initiate.indexOf("atomic_store(&gKeelDisplayResetPending, YES)");
  const applyCall = initiate.indexOf("KeelDisplayApplyBadgeZero(sequence)");
  assert.ok(pendingSet >= 0 && applyCall > pendingSet);
  assert.match(initiate, /!atomic_load\(&gKeelDisplayNewSessionEntered\)/);
  assert.match(initiate, /!atomic_load\(&gKeelDisplayDeliveredClearAttempted\)/);
  assert.match(initiate, /atomic_store\(&gKeelDisplayDeliveredClearAttempted, YES\)[\s\S]*?removeAllDeliveredNotifications/);
  assert.match(
    initiate,
    /if \(@available\(iOS 16\.0, \*\)\) \{[\s\S]*?return KeelAppBadgeDisplayStateInitiated;/,
  );

  const retry = sliceBetween(
    displayCode,
    "KeelAppBadgeDisplayState keel_app_badge_display_reset_retry_icon_only",
    "void keel_app_badge_display_reset_note_new_session",
  );
  assert.doesNotMatch(retry, /removeAllDeliveredNotifications/);
  assert.match(retry, /KeelDisplayApplyBadgeZero\(sequence\)/);
  assert.match(retry, /gKeelDisplayResetPending/);

  const resume = sliceBetween(
    displayCode,
    "KeelAppBadgeDisplayState keel_app_badge_display_reset_resume_icon_only",
    "void keel_app_badge_display_reset_note_new_session",
  );
  assert.match(displayHeader, /keel_app_badge_display_reset_resume_icon_only/);
  assert.match(resume, /atomic_store\(&gKeelDisplayResetPending, YES\)/);
  assert.doesNotMatch(resume, /removeAllDeliveredNotifications/);
  assert.match(resume, /KeelDisplayApplyBadgeZero\(sequence\)/);

  assert.equal(
    (displayCode.match(/removeAllDeliveredNotifications/g) ?? []).length,
    1,
  );
  assert.doesNotMatch(displayCode, /dispatch_sync|dispatch_semaphore|semaphore_wait|waitUntilDone/);
  assert.doesNotMatch(displayCode, /NSLock|flock|KeelBadgeProcessLock/);

  const reset = sliceBetween(
    displayCode,
    "KeelAppBadgeResetResult keel_app_badge_reset_for_lifecycle",
    "bool keel_app_badge_begin_account_delete",
  );
  assert.match(reset, /keel_app_badge_ledger_reset_for_lifecycle\(\)/);
  assert.match(reset, /keel_app_badge_display_reset_initiate\(YES\)/);
  assert.match(reset, /result\.ledger_ok = ledgerOk/);
  assert.match(reset, /result\.display_state = \(int64_t\)displayState/);
  assert.match(displayCode, /keel_app_badge_display_reset_note_new_session/);
});

test("NSE only mutates content.badge through the ledger block and preserves mid", () => {
  assert.match(notificationCode, /originalContent\.userInfo\[@"mid"\]/);
  assert.match(notificationCode, /keel_app_badge_process_notification_mid\(mid/);
  assert.match(notificationCode, /content\.badge = @\(badge\)/);
  assert.match(notificationCode, /serviceExtensionTimeWillExpire/);
  assert.match(notificationCode, /deliverBestAttemptIfNeeded/);
  assert.match(notificationCode, /contentHandlerCalled/);
  assert.doesNotMatch(notificationCode, /removeAllDeliveredNotifications/);
  assert.doesNotMatch(notificationCode, /setBadgeCount|applicationIconBadgeNumber/);
  assert.doesNotMatch(notificationCode, /NSLog|UserDefaults|sqlite|SecItem|Keychain|vault|peer|address/);
});

test("shared ledger and NSE code do not touch forbidden data sources or log", () => {
  const combined = ledgerCode + displayCode + notificationCode;
  assert.doesNotMatch(
    combined,
    /\b(NSLog|OSLog|NSUserDefaults|sqlite3?|SecItem|Keychain|vault|peer|token|address)\b/i,
  );
  assert.doesNotMatch(combined, /group\.com\.huaxia\.keel|group\.org\.dessage\.keel/);
  assert.match(ledgerCode, /KeelAppGroupIdentifier/);
  assert.match(ledgerCode, /hasPrefix:@"group\."/);
});

test("xcodegen config wires NSE target, shared sources, privacy manifests, and App Group", () => {
  assert.match(projectYml, /KEEL_APP_GROUP_ID: group\.com\.huaxia\.keel/);
  assert.match(projectYml, /NotificationService:\s*\n\s+type: app-extension/);
  assert.match(projectYml, /PRODUCT_BUNDLE_IDENTIFIER: com\.huaxia\.keel\.NotificationService/);
  assert.match(projectYml, /NSExtensionPointIdentifier: com\.apple\.usernotifications\.service/);
  assert.match(projectYml, /NSExtensionPrincipalClass: NotificationService/);
  assert.match(projectYml, /- target: NotificationService\s*\n\s+embed: true/);
  assert.match(projectYml, /- path: Shared/);
  assert.match(projectYml, /KeelAppGroupIdentifier: "\$\(KEEL_APP_GROUP_ID\)"/);
  assert.match(projectYml, /com\.apple\.security\.application-groups/);

  assert.match(appInfo, /<key>KeelAppGroupIdentifier<\/key>\s*<string>\$\(KEEL_APP_GROUP_ID\)<\/string>/);
  assert.match(extensionInfo, /<key>KeelAppGroupIdentifier<\/key>\s*<string>\$\(KEEL_APP_GROUP_ID\)<\/string>/);
  assert.match(extensionInfo, /<key>NSExtensionPointIdentifier<\/key>\s*<string>com\.apple\.usernotifications\.service<\/string>/);
  assert.match(extensionInfo, /<key>NSExtensionPrincipalClass<\/key>\s*<string>NotificationService<\/string>/);

  assert.match(appEntitlements, /com\.apple\.developer\.default-data-protection<\/key>\s*<string>NSFileProtectionComplete<\/string>/);
  assert.match(appEntitlements, /com\.apple\.security\.application-groups<\/key>\s*<array>\s*<string>\$\(KEEL_APP_GROUP_ID\)<\/string>/);
  assert.match(extensionEntitlements, /com\.apple\.security\.application-groups<\/key>\s*<array>\s*<string>\$\(KEEL_APP_GROUP_ID\)<\/string>/);
  assert.doesNotMatch(extensionEntitlements, /aps-environment/);

  for (const versionKey of ["CFBundleShortVersionString", "CFBundleVersion"]) {
    const appValue = new RegExp(`<key>${versionKey}</key>\\s*<string>([^<]+)</string>`).exec(appInfo)?.[1];
    const extValue = new RegExp(`<key>${versionKey}</key>\\s*<string>([^<]+)</string>`).exec(extensionInfo)?.[1];
    assert.ok(appValue && appValue === extValue, `${versionKey} mismatch`);
  }

  assert.match(pbxproj, /productType = "com\.apple\.product-type\.app-extension"/);
  assert.match(pbxproj, /NotificationService\.appex in Embed Foundation Extensions/);
  const privacyBuildFiles = pbxproj
    .split("\n")
    .filter(
      (line) =>
        line.includes("PrivacyInfo.xcprivacy in Resources") &&
        line.includes("isa = PBXBuildFile"),
    );
  assert.equal(privacyBuildFiles.length, 2);
  assert.match(pbxproj, /KEEL_APP_GROUP_ID = group\.com\.huaxia\.keel;/);
});

test("PrivacyInfo manifests are minimal and declare file timestamp reason C617.1", () => {
  for (const manifest of [appPrivacy, extensionPrivacy]) {
    assert.match(manifest, /<key>NSPrivacyTracking<\/key>\s*<false\/>/);
    assert.match(manifest, /<key>NSPrivacyTrackingDomains<\/key>\s*<array\/>/);
    assert.match(manifest, /<key>NSPrivacyCollectedDataTypes<\/key>\s*<array\/>/);
    assert.match(manifest, /NSPrivacyAccessedAPICategoryFileTimestamp/);
    assert.match(manifest, /<string>C617\.1<\/string>/);
  }
});

test("shell badge wiring fails closed across login, logout, lock, background, erase and invalidation", () => {
  const core = read("../src-tauri/src/core.rs");
  const push = read("../src-tauri/src/push_bridge.rs");
  assert.match(
    ledgerHeader,
    /typedef struct \{\s*bool ledger_ok;\s*int64_t display_state;\s*\} KeelAppBadgeResetResult;/,
  );
  assert.match(
    push,
    /#\[repr\(C\)\][\s\S]{0,120}pub\(crate\) struct KeelAppBadgeResetResult/,
  );
  assert.match(push, /pub\(crate\) struct KeelAppBadgeResetResult/);
  assert.match(push, /ledger_ok: bool/);
  assert.match(push, /display_state: i64/);
  for (const symbol of [
    "keel_app_badge_reset_for_lifecycle",
    "keel_app_badge_begin_account_delete",
    "keel_app_badge_mark_inactive",
    "keel_app_badge_write_tombstone_and_bump",
    "keel_app_badge_arm_calibration",
    "keel_app_badge_current_generation",
    "keel_app_badge_armed_generation",
    "keel_app_badge_display_reset_resume_icon_only",
    "keel_app_badge_display_reset_note_new_session",
  ]) {
    assert.match(push, new RegExp(symbol));
  }
  assert.match(push, /APP_BADGE_OPS_LOCK/);
  assert.match(push, /\.keel-badge-reset\.pending/);
  assert.match(push, /\.keel-badge-display\.pending/);
  assert.match(push, /\.keel-badge-account-delete\.pending/);

  assert.match(core, /fn app_badge_state_dir\(&self\)/);
  assert.match(core, /app_badge_blocks_status\(/);
  assert.match(core, /async fn reset_app_badge_for_login/);
  assert.match(core, /async fn finish_login_app_badge/);
  assert.match(core, /note_new_session_and_resume_display_app_badge/);
  assert.match(core, /arm_app_badge_calibration/);
  assert.match(core, /mark_app_badge_inactive/);
  assert.match(core, /handle_session_invalidated_app_badge/);
  assert.match(core, /begin_account_delete_app_badge/);
  assert.match(core, /clear_account_delete_app_badge_latch/);

  // Session invalidation stays minimal on the event-sink path: only tombstone
  // + bump there, never the full lifecycle reset.
  const invalidation = sliceBetween(
    core,
    "fn on_session_invalidated(&self)",
    "fn finish_successful_logout(&self)",
  );
  assert.match(invalidation, /handle_session_invalidated_app_badge/);
  assert.doesNotMatch(invalidation, /reset_app_badge_for_lifecycle/);

  // Login resets before the kernel login and finishes with note-new-session +
  // arm on both the gate-active and ordinary paths.
  const resetResult = core.indexOf("async fn reset_app_badge_for_login");
  assert.ok(resetResult >= 0);
  assert.ok(core.indexOf("reset_app_badge_for_login().await?") > resetResult);
  assert.ok(
    (core.match(/finish_login_app_badge\(\)\.await/g) ?? []).length >= 2,
  );

  // Logout reset is outside the marker_ok branch.
  const logout = sliceBetween(
    core,
    "fn finish_successful_logout(&self)",
    "fn start_messaging_ws(",
  );
  assert.match(logout, /reset_app_badge_for_lifecycle/);
  assert.ok(
    logout.indexOf("reset_app_badge_for_lifecycle") <
      logout.indexOf("let marker_ok"),
  );

  // Erase integrates ledger_ok into the completion latch and clears the
  // durable account-delete latch only when the whole erase completes.
  const erase = sliceBetween(
    core,
    "fn erase_local_data_with_reason",
    "fn clear_webview_data",
  );
  assert.match(erase, /let mut badge_ledger_ok/);
  assert.match(erase, /complete = complete && badge_ledger_ok/);
  assert.match(erase, /clear_account_delete_app_badge_latch/);
  assert.match(erase, /if complete \{\s*Ok\(\(\)\)/);

  // Suspicious-marker remediation clears the badge latch only after complete,
  // badge_ledger_ok, and !latched all hold; failure paths keep it intact.
  const remediation = sliceBetween(
    core,
    "if clear_marker_after_cleanup {",
    "if !complete || latched || !badge_ledger_ok {",
  );
  const successGuard = remediation.indexOf(
    "if complete && badge_ledger_ok && !latched {",
  );
  const latchClear = remediation.indexOf(
    "clear_account_delete_app_badge_latch",
  );
  assert.ok(successGuard >= 0 && latchClear > successGuard);
  assert.equal(
    remediation.slice(0, successGuard).includes("clear_account_delete_app_badge_latch"),
    false,
  );

  // Persistent badge flags fsync the parent directory and persist display
  // pending before clear-able reset state; failure keeps reset pending.
  assert.match(push, /fn sync_app_badge_parent_dir/);
  assert.match(push, /\.sync_all\(\)/);
  const resetFn = sliceBetween(
    push,
    "fn reset_app_badge_locked",
    "pub(crate) fn reset_app_badge_for_lifecycle",
  );
  assert.ok(
    resetFn.indexOf("APP_BADGE_DISPLAY_PENDING_FILE, true") <
      resetFn.indexOf("native::reset_for_lifecycle()"),
  );
  assert.ok(
    resetFn.indexOf("persist_display_pending") <
      resetFn.indexOf("APP_BADGE_RESET_PENDING_FILE, false"),
  );
});

test("iOS build wrappers patch, restore, and verify both app and NotificationService versions", () => {
  assert.match(
    buildNumberScript,
    /DEFAULT_EXTENSION_PLIST="\$ROOT\/src-tauri\/gen\/apple\/NotificationService\/Info\.plist"/,
  );
  assert.match(
    buildNumberScript,
    /plists\+=\("\$DEFAULT_PLIST" "\$DEFAULT_EXTENSION_PLIST"\)/,
  );
  assert.match(buildNumberScript, /for target in "\$\{plists\[@\]\}"; do/);
  assert.match(buildNumberScript, /CFBundleShortVersionString mismatch/);
  assert.match(buildNumberScript, /write_version "\$target" "\$version"/);
  assert.match(buildNumberScript, /plutil -extract CFBundleShortVersionString raw/);

  assert.match(
    archiveScript,
    /PRODUCT_EXTENSION_PLIST="\$APPLE_DIR\/build\/keel-ios_iOS\.xcarchive\/Products\/Applications\/Keel\.app\/PlugIns\/NotificationService\.appex\/Info\.plist"/,
  );
  assert.match(
    archiveScript,
    /Payload\/Keel\.app\/PlugIns\/NotificationService\.appex\/Info\.plist/,
  );
  assert.match(archiveScript, /select_archived_source\(\)/);
  assert.match(archiveScript, /archive_ipa_has_entry\(\)/);
  assert.match(archiveScript, /\/usr\/bin\/unzip -Z1/);
  assert.match(archiveScript, /refusing xcarchive fallback/);
  assert.match(archiveScript, /select_archived_source \|\| exit 1/);
  assert.match(archiveScript, /read_archived_value_for CFBundleVersion "main app" main/);
  assert.match(archiveScript, /read_archived_value_for CFBundleVersion "NotificationService" extension/);
  assert.match(archiveScript, /read_archived_value_for CFBundleShortVersionString "main app" main/);
  assert.match(archiveScript, /read_archived_value_for CFBundleShortVersionString "NotificationService" extension/);
  assert.match(archiveScript, /extension_actual" != "\$version"/);
  assert.match(archiveScript, /main app CFBundleShortVersionString \$main_short != NotificationService \$extension_short/);
  // Preflight is read-only before backups on both targets.
  assert.ok(
    buildNumberScript.indexOf("created_backups=()") >
      buildNumberScript.indexOf("Read-only preflight for every target"),
  );

  assert.match(
    simPackageScript,
    /PRODUCT_EXTENSION_PLIST="\$PRODUCT\/PlugIns\/NotificationService\.appex\/Info\.plist"/,
  );
  assert.match(simPackageScript, /NotificationService CFBundleVersion/);
  assert.match(simPackageScript, /NotificationService CFBundleShortVersionString/);
});

test("ios-archive fixture fails closed when the IPA lacks the extension plist", () => {
  const script = fileURLToPath(
    new URL("../scripts/ios-archive-fixture-test.sh", import.meta.url),
  );
  const result = spawnSync("bash", [script], { encoding: "utf8" });
  assert.equal(
    result.status,
    0,
    result.stderr || result.stdout || `fixture exited ${result.status}`,
  );
});
