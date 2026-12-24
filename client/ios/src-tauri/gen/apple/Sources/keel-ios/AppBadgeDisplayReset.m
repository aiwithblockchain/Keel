#import "AppBadgeDisplayReset.h"

#import <UIKit/UIKit.h>
#import <UserNotifications/UserNotifications.h>
#import <dispatch/dispatch.h>
#include <stdatomic.h>

static _Atomic BOOL gKeelDisplayResetPending = NO;
static _Atomic NSInteger gKeelDisplayState = KeelAppBadgeDisplayStateNotRequested;
static _Atomic uint64_t gKeelDisplayOpSequence = 0;
static _Atomic BOOL gKeelDisplayNewSessionEntered = NO;
static _Atomic BOOL gKeelDisplayDeliveredClearAttempted = NO;
static _Atomic NSUInteger gKeelDisplayTestFaults = KeelAppBadgeDisplayFaultNone;

static void KeelDisplayRunOnMain(dispatch_block_t block) {
    if ([NSThread isMainThread]) {
        block();
        return;
    }
    dispatch_async(dispatch_get_main_queue(), block);
}

static void KeelDisplayApplyBadgeZero(uint64_t sequence) {
    // Main-thread only. Never acquires the badge ledger lock and never waits
    // for the asynchronous completion handler.
    if (atomic_load(&gKeelDisplayOpSequence) != sequence) {
        return;
    }
    if (@available(iOS 16.0, *)) {
        if ((atomic_load(&gKeelDisplayTestFaults) & KeelAppBadgeDisplayFaultSetBadgeError) != 0) {
            // Test injection: behave as if completion reported a non-nil error.
            // display_reset_pending is retained and state becomes Failed.
            atomic_store(&gKeelDisplayState, KeelAppBadgeDisplayStateFailed);
            return;
        }
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        [center setBadgeCount:0
            withCompletionHandler:^(NSError *error) {
              if (atomic_load(&gKeelDisplayOpSequence) != sequence) {
                  return;
              }
              if (error == nil) {
                  atomic_store(&gKeelDisplayResetPending, NO);
                  atomic_store(&gKeelDisplayState, KeelAppBadgeDisplayStateConfirmed);
              } else {
                  // Completion failed: keep display_reset_pending for retry.
                  atomic_store(&gKeelDisplayState, KeelAppBadgeDisplayStateFailed);
              }
            }];
        return;
    }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    if ((atomic_load(&gKeelDisplayTestFaults) & KeelAppBadgeDisplayFaultReadbackMismatch) != 0) {
        atomic_store(&gKeelDisplayState, KeelAppBadgeDisplayStateFailed);
        return;
    }
    UIApplication *application = [UIApplication sharedApplication];
    application.applicationIconBadgeNumber = 0;
    if (application.applicationIconBadgeNumber == 0) {
        atomic_store(&gKeelDisplayResetPending, NO);
        atomic_store(&gKeelDisplayState, KeelAppBadgeDisplayStateConfirmed);
    } else {
        // Read-back mismatch: keep display_reset_pending for retry.
        atomic_store(&gKeelDisplayState, KeelAppBadgeDisplayStateFailed);
    }
#pragma clang diagnostic pop
}

KeelAppBadgeDisplayState keel_app_badge_display_reset_initiate(BOOL clearDeliveredNotifications) {
    uint64_t sequence = atomic_fetch_add(&gKeelDisplayOpSequence, 1) + 1;
    // display_reset_pending is set before setBadgeCount(0) is called.
    atomic_store(&gKeelDisplayResetPending, YES);
    atomic_store(&gKeelDisplayState, KeelAppBadgeDisplayStateInitiated);
    atomic_store(&gKeelDisplayNewSessionEntered, NO);
    atomic_store(&gKeelDisplayDeliveredClearAttempted, NO);
    BOOL clearDelivered = clearDeliveredNotifications ? YES : NO;
    if (clearDelivered) {
        // Decoupled from the badge sequence so a later icon-only retry cannot
        // cancel a pending delivered-notification clear for the old session.
        KeelDisplayRunOnMain(^{
          if (!atomic_load(&gKeelDisplayNewSessionEntered) &&
              !atomic_load(&gKeelDisplayDeliveredClearAttempted)) {
              atomic_store(&gKeelDisplayDeliveredClearAttempted, YES);
              // removeAllDeliveredNotifications has no completion handler. The
              // call itself is treated as best-effort handled and is never
              // retried in an unbounded loop.
              [[UNUserNotificationCenter currentNotificationCenter] removeAllDeliveredNotifications];
          }
        });
    }
    KeelDisplayRunOnMain(^{
      if (atomic_load(&gKeelDisplayOpSequence) != sequence) {
          return;
      }
      KeelDisplayApplyBadgeZero(sequence);
    });
    if (@available(iOS 16.0, *)) {
        // setBadgeCount completion is asynchronous; reset only reports
        // initiated/awaiting on this path, never a definite success value.
        return KeelAppBadgeDisplayStateInitiated;
    }
    return (KeelAppBadgeDisplayState)atomic_load(&gKeelDisplayState);
}

KeelAppBadgeDisplayState keel_app_badge_display_reset_retry_icon_only(void) {
    if (!atomic_load(&gKeelDisplayResetPending)) {
        return (KeelAppBadgeDisplayState)atomic_load(&gKeelDisplayState);
    }
    uint64_t sequence = atomic_fetch_add(&gKeelDisplayOpSequence, 1) + 1;
    atomic_store(&gKeelDisplayState, KeelAppBadgeDisplayStateInitiated);
    KeelDisplayRunOnMain(^{
      if (atomic_load(&gKeelDisplayOpSequence) != sequence) {
          return;
      }
      // Retry only the icon zero; never clear delivered notifications.
      KeelDisplayApplyBadgeZero(sequence);
    });
    return (KeelAppBadgeDisplayState)atomic_load(&gKeelDisplayState);
}

KeelAppBadgeDisplayState keel_app_badge_display_reset_resume_icon_only(void) {
    uint64_t sequence = atomic_fetch_add(&gKeelDisplayOpSequence, 1) + 1;
    atomic_store(&gKeelDisplayResetPending, YES);
    atomic_store(&gKeelDisplayState, KeelAppBadgeDisplayStateInitiated);
    KeelDisplayRunOnMain(^{
      if (atomic_load(&gKeelDisplayOpSequence) != sequence) {
          return;
      }
      KeelDisplayApplyBadgeZero(sequence);
    });
    if (@available(iOS 16.0, *)) {
        return KeelAppBadgeDisplayStateInitiated;
    }
    return (KeelAppBadgeDisplayState)atomic_load(&gKeelDisplayState);
}

void keel_app_badge_display_reset_note_new_session(void) {
    atomic_store(&gKeelDisplayNewSessionEntered, YES);
}

BOOL keel_app_badge_display_reset_pending(void) {
    return atomic_load(&gKeelDisplayResetPending);
}

KeelAppBadgeDisplayState keel_app_badge_display_reset_state(void) {
    return (KeelAppBadgeDisplayState)atomic_load(&gKeelDisplayState);
}

void keel_app_badge_display_reset_set_test_faults(NSUInteger faults) {
    atomic_store(&gKeelDisplayTestFaults, faults);
}

NSUInteger keel_app_badge_display_reset_test_faults(void) {
    return atomic_load(&gKeelDisplayTestFaults);
}

KeelAppBadgeResetResult keel_app_badge_reset_for_lifecycle(void) {
    BOOL ledgerOk = keel_app_badge_ledger_reset_for_lifecycle();
    KeelAppBadgeDisplayState displayState = keel_app_badge_display_reset_initiate(YES);
    KeelAppBadgeResetResult result;
    result.ledger_ok = ledgerOk ? true : false;
    result.display_state = (int64_t)displayState;
    return result;
}

bool keel_app_badge_begin_account_delete(void) {
    BOOL ledgerOk = keel_app_badge_ledger_begin_account_delete();
    (void)keel_app_badge_display_reset_initiate(YES);
    return ledgerOk;
}
