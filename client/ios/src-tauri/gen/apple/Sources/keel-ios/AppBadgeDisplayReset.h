#pragma once

#import "AppBadgeLedger.h"

#ifdef __cplusplus
extern "C" {
#endif

// Test-only display fault injection. Faults retain display_reset_pending and
// mark the state Failed; they never report a confirmed display reset.
typedef NS_OPTIONS(NSUInteger, KeelAppBadgeDisplayFault) {
    KeelAppBadgeDisplayFaultNone = 0,
    KeelAppBadgeDisplayFaultSetBadgeError = 1 << 0,
    KeelAppBadgeDisplayFaultReadbackMismatch = 1 << 1,
};

void keel_app_badge_display_reset_set_test_faults(NSUInteger faults);
NSUInteger keel_app_badge_display_reset_test_faults(void);

// Starts a lifecycle display reset. display_reset_pending is set before
// setBadgeCount(0) is invoked. The call never blocks waiting for the async
// completion handler; callers observe convergence via pending/state.
KeelAppBadgeDisplayState keel_app_badge_display_reset_initiate(BOOL clearDeliveredNotifications);

// Startup/foreground/new-session retry: only retries the icon zero; never
// calls removeAllDeliveredNotifications.
KeelAppBadgeDisplayState keel_app_badge_display_reset_retry_icon_only(void);

// Cross-process recovery for a persisted display reset pending flag: seeds the
// process-local pending latch and retries only the icon zero. Never clears
// delivered notifications (a new session may already own them).
KeelAppBadgeDisplayState keel_app_badge_display_reset_resume_icon_only(void);

// Marks that a new session has been entered so an older pending reset cannot
// clear the new session's delivered notifications.
void keel_app_badge_display_reset_note_new_session(void);

BOOL keel_app_badge_display_reset_pending(void);
KeelAppBadgeDisplayState keel_app_badge_display_reset_state(void);

#ifdef __cplusplus
}
#endif
