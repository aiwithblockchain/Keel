// Host execution tests for AppBadgeDisplayReset.m source logic.
//
// UIKit/UserNotifications are host stubs under tests/app-badge/stubs; the real
// AppBadgeDisplayReset.m state machine runs offline against them. This is not
// an app build and does not touch a simulator/device. Real UNUserNotificationCenter
// completion timing and the legacy iOS 15 read-back path remain covered by the
// final unified build batch / static review.

#import <Foundation/Foundation.h>
#import <dispatch/dispatch.h>

#import "AppBadgeDisplayReset.h"
#import "UIKit/UIKit.h"
#import "UserNotifications/UserNotifications.h"

NS_ASSUME_NONNULL_BEGIN

static int gKeelFailures = 0;

static void reportCheck(int condition, const char *message, const char *file, int line) {
    if (!condition) {
        fprintf(stderr, "FAIL %s:%d: %s\n", file, line, message);
        gKeelFailures++;
    }
}

#define CHECK(condition)                                                        \
    do {                                                                        \
        if (!(condition)) {                                                     \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #condition);\
            gKeelFailures++;                                                    \
        }                                                                       \
    } while (0)
#define CHECK_MSG(condition, message) reportCheck((condition) ? 1 : 0, (message), __FILE__, __LINE__)

static NSInteger gKeelBadge = 0;
static int gKeelSetBadgeCalls = 0;
static int gKeelDeliveredClearCalls = 0;
static BOOL gKeelPendingAtSetBadge = NO;
static NSInteger gKeelSetBadgeMode = 0; // 0 immediate success, 1 immediate error, 2 defer
static NSMutableArray *gKeelDeferredCompletions = nil;
static BOOL gKeelLedgerOk = YES;

@implementation UIApplication
+ (instancetype)sharedApplication {
    static UIApplication *application = nil;
    if (application == nil) {
        application = [[UIApplication alloc] init];
    }
    return application;
}
@end

@implementation UNUserNotificationCenter
+ (instancetype)currentNotificationCenter {
    static UNUserNotificationCenter *center = nil;
    if (center == nil) {
        center = [[UNUserNotificationCenter alloc] init];
    }
    return center;
}

- (void)removeAllDeliveredNotifications {
    gKeelDeliveredClearCalls++;
}

- (void)setBadgeCount:(NSInteger)count
    withCompletionHandler:(void (^ _Nullable)(NSError * _Nullable error))completionHandler {
    gKeelSetBadgeCalls++;
    gKeelPendingAtSetBadge = keel_app_badge_display_reset_pending();
    gKeelBadge = count;
    if (completionHandler == nil) {
        return;
    }
    if (gKeelSetBadgeMode == 2) {
        [gKeelDeferredCompletions addObject:[completionHandler copy]];
        return;
    }
    NSError *error = gKeelSetBadgeMode == 1
        ? [NSError errorWithDomain:@"keel-display-host-test" code:1 userInfo:nil]
        : nil;
    completionHandler(error);
}
@end

bool keel_app_badge_ledger_reset_for_lifecycle(void) { return gKeelLedgerOk; }
bool keel_app_badge_ledger_begin_account_delete(void) { return gKeelLedgerOk; }

static void settleDisplay(void) {
    gKeelSetBadgeMode = 0;
    gKeelDeferredCompletions = [NSMutableArray array];
    keel_app_badge_display_reset_set_test_faults(KeelAppBadgeDisplayFaultNone);
    // Converge any state left by an earlier case through a successful NO/0
    // path (does not clear delivered notifications).
    (void)keel_app_badge_display_reset_initiate(NO);
    CHECK(!keel_app_badge_display_reset_pending());
    CHECK(keel_app_badge_display_reset_state() == KeelAppBadgeDisplayStateConfirmed);
    gKeelSetBadgeCalls = 0;
    gKeelDeliveredClearCalls = 0;
    gKeelPendingAtSetBadge = NO;
    gKeelBadge = 123;
    gKeelLedgerOk = YES;
}

static void invokeDeferredCompletion(NSUInteger index, NSError * _Nullable error) {
    CHECK(index < gKeelDeferredCompletions.count);
    if (index >= gKeelDeferredCompletions.count) {
        return;
    }
    void (^completion)(NSError * _Nullable) =
        (void (^)(NSError * _Nullable))[gKeelDeferredCompletions objectAtIndex:index];
    completion(error);
}

static void testInitiateSetsPendingBeforeBadgeZeroAndConfirms(void) {
    settleDisplay();
    KeelAppBadgeDisplayState result =
        keel_app_badge_display_reset_initiate(YES);
    CHECK(result == KeelAppBadgeDisplayStateInitiated);
    CHECK_MSG(gKeelPendingAtSetBadge, "pending must be set before setBadgeCount");
    CHECK(gKeelSetBadgeCalls == 1);
    CHECK(gKeelBadge == 0);
    CHECK(gKeelDeliveredClearCalls == 1);
    CHECK(!keel_app_badge_display_reset_pending());
    CHECK(keel_app_badge_display_reset_state() == KeelAppBadgeDisplayStateConfirmed);
    printf("PASS display-initiate-pending-before-zero-confirms\n");
}

static void testErrorRetainsPendingAndRetryOnlyZeroesIcon(void) {
    settleDisplay();
    gKeelSetBadgeMode = 1;
    (void)keel_app_badge_display_reset_initiate(NO);
    CHECK_MSG(keel_app_badge_display_reset_pending(), "failed completion must keep display_reset_pending");
    CHECK(keel_app_badge_display_reset_state() == KeelAppBadgeDisplayStateFailed);
    CHECK(gKeelSetBadgeCalls == 1);
    CHECK(gKeelDeliveredClearCalls == 0);

    gKeelSetBadgeMode = 0;
    gKeelPendingAtSetBadge = NO;
    (void)keel_app_badge_display_reset_retry_icon_only();
    CHECK_MSG(gKeelPendingAtSetBadge, "retry still runs with pending set");
    CHECK(!keel_app_badge_display_reset_pending());
    CHECK(keel_app_badge_display_reset_state() == KeelAppBadgeDisplayStateConfirmed);
    CHECK(gKeelSetBadgeCalls == 2);
    CHECK(gKeelBadge == 0);
    CHECK_MSG(gKeelDeliveredClearCalls == 0, "retry_icon_only must never clear delivered notifications");

    int callsBefore = gKeelSetBadgeCalls;
    (void)keel_app_badge_display_reset_retry_icon_only();
    CHECK_MSG(gKeelSetBadgeCalls == callsBefore, "converged retry_icon_only is a no-op");
    printf("PASS display-error-retains-pending-retry-icon-only\n");
}

static void testSequenceCancelsStaleCompletion(void) {
    settleDisplay();
    gKeelSetBadgeMode = 2;
    (void)keel_app_badge_display_reset_initiate(NO);
    CHECK(gKeelSetBadgeCalls == 1);
    CHECK(gKeelDeferredCompletions.count == 1);
    CHECK(keel_app_badge_display_reset_pending());
    CHECK(keel_app_badge_display_reset_state() == KeelAppBadgeDisplayStateInitiated);

    (void)keel_app_badge_display_reset_initiate(NO);
    CHECK(gKeelSetBadgeCalls == 2);
    CHECK(gKeelDeferredCompletions.count == 2);

    // Old sequence's completion arrives late and must be ignored.
    invokeDeferredCompletion(0, nil);
    CHECK_MSG(keel_app_badge_display_reset_pending(), "stale completion must not clear newer pending state");
    CHECK(keel_app_badge_display_reset_state() == KeelAppBadgeDisplayStateInitiated);

    invokeDeferredCompletion(1, nil);
    CHECK(!keel_app_badge_display_reset_pending());
    CHECK(keel_app_badge_display_reset_state() == KeelAppBadgeDisplayStateConfirmed);
    printf("PASS display-sequence-cancels-stale-completion\n");
}

static void testResumeIconOnlyNeverClearsDelivered(void) {
    settleDisplay();
    gKeelSetBadgeMode = 0;
    (void)keel_app_badge_display_reset_resume_icon_only();
    CHECK_MSG(gKeelPendingAtSetBadge, "resume seeds pending before setBadgeCount");
    CHECK(gKeelSetBadgeCalls == 1);
    CHECK(gKeelBadge == 0);
    CHECK_MSG(gKeelDeliveredClearCalls == 0, "resume_icon_only must never clear delivered notifications");
    CHECK(!keel_app_badge_display_reset_pending());
    CHECK(keel_app_badge_display_reset_state() == KeelAppBadgeDisplayStateConfirmed);
    printf("PASS display-resume-icon-only-never-clears-delivered\n");
}

static void testResetForLifecycleInitiatesDisplayEvenWhenLedgerFails(void) {
    settleDisplay();
    gKeelLedgerOk = NO;
    gKeelSetBadgeMode = 0;
    KeelAppBadgeResetResult result = keel_app_badge_reset_for_lifecycle();
    CHECK(!result.ledger_ok);
    CHECK(result.display_state == KeelAppBadgeDisplayStateInitiated);
    CHECK(gKeelSetBadgeCalls == 1);
    CHECK(gKeelBadge == 0);
    CHECK(!keel_app_badge_display_reset_pending());
    printf("PASS display-reset-for-lifecycle-independent-of-ledger\n");
}

static void testNoteNewSessionSuppressesOldResetDeliveredClear(void) {
    settleDisplay();
    gKeelSetBadgeMode = 0;
    dispatch_semaphore_t returned = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        // Called off-main so delivered-clear and badge-zero blocks queue on
        // the main queue instead of running inline.
        (void)keel_app_badge_display_reset_initiate(YES);
        dispatch_semaphore_signal(returned);
    });
    CHECK(dispatch_semaphore_wait(returned,
                                  dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0);

    // A new session enters before the queued delivered-clear block runs.
    keel_app_badge_display_reset_note_new_session();
    __block BOOL drained = NO;
    dispatch_async(dispatch_get_main_queue(), ^{
        drained = YES;
    });
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:2.0];
    while (!drained && deadline.timeIntervalSinceNow > 0) {
        [[NSRunLoop mainRunLoop] runMode:NSDefaultRunLoopMode
                              beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
    CHECK(drained);
    CHECK_MSG(gKeelDeliveredClearCalls == 0, "new session must suppress the older reset delivered clear");
    CHECK_MSG(gKeelSetBadgeCalls == 1, "icon-zero still converges after new session");
    CHECK(gKeelBadge == 0);
    printf("PASS display-new-session-suppresses-old-delivered-clear\n");
}

NS_ASSUME_NONNULL_END

int main(void) {
    @autoreleasepool {
        testInitiateSetsPendingBeforeBadgeZeroAndConfirms();
        testErrorRetainsPendingAndRetryOnlyZeroesIcon();
        testSequenceCancelsStaleCompletion();
        testResumeIconOnlyNeverClearsDelivered();
        testResetForLifecycleInitiatesDisplayEvenWhenLedgerFails();
        testNoteNewSessionSuppressesOldResetDeliveredClear();
        if (gKeelFailures != 0) {
            fprintf(stderr, "AppBadgeDisplayResetHostTest: %d failure(s)\n", gKeelFailures);
            return 1;
        }
        printf("AppBadgeDisplayResetHostTest: all checks passed\n");
        return 0;
    }
}
