#pragma once

#import <Foundation/Foundation.h>
#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Display cleanup is an asynchronous convergence state machine. Only the
// synchronous iOS 15 read-back path can report Confirmed immediately.
typedef NS_ENUM(NSInteger, KeelAppBadgeDisplayState) {
    KeelAppBadgeDisplayStateNotRequested = 0,
    KeelAppBadgeDisplayStateInitiated = 1,
    KeelAppBadgeDisplayStateConfirmed = 2,
    KeelAppBadgeDisplayStateFailed = 3,
};

typedef struct {
    bool ledger_ok;
    int64_t display_state;
} KeelAppBadgeResetResult;

typedef NS_ENUM(NSInteger, KeelAppBadgeNSEOutcome) {
    KeelAppBadgeNSEOutcomeFailClosed = 0,
    KeelAppBadgeNSEOutcomeUnchanged = 1,
    KeelAppBadgeNSEOutcomeIncremented = 2,
};

typedef void (^KeelAppBadgeApplyBlock)(uint64_t badge);

// Test-only fault injection. Faults only force fail-closed paths; they never
// bypass validation or make a rejected operation succeed.
typedef NS_OPTIONS(NSUInteger, KeelAppBadgeFault) {
    KeelAppBadgeFaultNone = 0,
    KeelAppBadgeFaultWriteSharedPending = 1 << 0,
    KeelAppBadgeFaultWriteTombstone = 1 << 1,
    KeelAppBadgeFaultWriteLedger = 1 << 2,
    KeelAppBadgeFaultRemoveTombstone = 1 << 3,
    KeelAppBadgeFaultRemoveSharedPending = 1 << 4,
    KeelAppBadgeFaultReadLedger = 1 << 5,
    KeelAppBadgeFaultReadMarkers = 1 << 6,
    KeelAppBadgeFaultLockTimeout = 1 << 7,
    KeelAppBadgeFaultRemoveLedger = 1 << 8,
};

// NSE entry point. The applyBadge block runs while the cross-process badge
// lock is still held, immediately after a successful ledger persistence. On
// fail-closed outcomes the block is never called and no badge is written.
KeelAppBadgeNSEOutcome keel_app_badge_process_notification_mid(
    NSString * _Nullable mid,
    KeelAppBadgeApplyBlock _Nullable applyBadge);

// Foreground authoritative calibration. Requires an armed current generation
// and rejects while tombstone/shared pending exist. The apply variant invokes
// applyBadge while the badge lock is held; the plain variant passes no block.
bool keel_app_badge_calibrate(int64_t count, uint64_t generation);
bool keel_app_badge_calibrate_and_apply(
    int64_t count,
    uint64_t generation,
    KeelAppBadgeApplyBlock _Nullable applyBadge);

// Ordinary background/lock: only flips active=false and preserves baseline.
// Refuses to touch the ledger while tombstone/shared pending exist.
bool keel_app_badge_mark_inactive(void);

// Read-only helpers used by lifecycle gates.
bool keel_app_badge_read_current(uint64_t * _Nullable outCurrent);
bool keel_app_badge_has_blocking_markers(void);

// Shared ledger operations (no UIKit dependency; safe in the app target).
bool keel_app_badge_ledger_reset_for_lifecycle(void);
bool keel_app_badge_ledger_begin_account_delete(void);
void keel_app_badge_write_tombstone_and_bump(void);
bool keel_app_badge_set_shared_pending(bool present);
bool keel_app_badge_cleanup_orphans(void);

// Native generation state: native is the sole source of truth. The initial
// authority generation is > 0; armedGeneration == 0 means "not armed".
uint64_t keel_app_badge_current_generation(void);
uint64_t keel_app_badge_armed_generation(void);
bool keel_app_badge_arm_calibration(uint64_t generation);

// App-target lifecycle entry points combining ledger reset with the async
// display cleanup state machine (implemented in AppBadgeDisplayReset.m).
KeelAppBadgeResetResult keel_app_badge_reset_for_lifecycle(void);
bool keel_app_badge_begin_account_delete(void);

void keel_app_badge_set_test_faults(NSUInteger faults);
NSUInteger keel_app_badge_test_faults(void);

#ifdef __cplusplus
}
#endif
