// Host execution tests for the real AppBadgeLedger.m source.
//
// This compiles and runs AppBadgeLedger.m with the macOS Foundation SDK only;
// UIKit/UserNotifications and AppBadgeDisplayReset.m are not involved. The
// App Group container lookup is redirected to a temporary directory so the
// real ledger/arm/NSE lock and persistence code executes offline. No archive,
// signing, xcodebuild or device work is performed.

#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#include <stdatomic.h>
#include <unistd.h>

#import "AppBadgeLedger.h"

static NSString *gKeelHostTestDir = nil;
static IMP gKeelOriginalInfoDictionary = NULL;
static IMP gKeelOriginalContainerURL = NULL;
static int gKeelFailures = 0;

#define CHECK(condition)                                                        \
    do {                                                                        \
        if (!(condition)) {                                                     \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #condition);\
            gKeelFailures++;                                                    \
        }                                                                       \
    } while (0)

@interface NSBundle (KeelBadgeHostTest)
- (NSDictionary *)keel_hostTestInfoDictionary;
@end

@implementation NSBundle (KeelBadgeHostTest)
- (NSDictionary *)keel_hostTestInfoDictionary {
    if (self == [NSBundle mainBundle]) {
        return @{@"KeelAppGroupIdentifier": @"group.keelbadgetest"};
    }
    return ((NSDictionary *(*)(id, SEL))gKeelOriginalInfoDictionary)(
        self, @selector(infoDictionary));
}
@end

@interface NSFileManager (KeelBadgeHostTest)
- (NSURL *)keel_hostTestContainerURLForSecurityApplicationGroupIdentifier:(NSString *)group;
@end

@implementation NSFileManager (KeelBadgeHostTest)
- (NSURL *)keel_hostTestContainerURLForSecurityApplicationGroupIdentifier:(NSString *)group {
    if ([group isEqualToString:@"group.keelbadgetest"]) {
        return [NSURL fileURLWithPath:gKeelHostTestDir];
    }
    if (gKeelOriginalContainerURL != NULL) {
        return ((NSURL *(*)(id, SEL, NSString *))gKeelOriginalContainerURL)(
            self, @selector(containerURLForSecurityApplicationGroupIdentifier:), group);
    }
    return nil;
}
@end

static void installHostTestSwizzles(void) {
    Method info = class_getInstanceMethod([NSBundle class], @selector(infoDictionary));
    Method testInfo = class_getInstanceMethod(
        [NSBundle class], @selector(keel_hostTestInfoDictionary));
    CHECK(info != NULL && testInfo != NULL);
    if (info != NULL && testInfo != NULL) {
        gKeelOriginalInfoDictionary = method_getImplementation(info);
        method_exchangeImplementations(info, testInfo);
    }

    SEL containerSel = @selector(containerURLForSecurityApplicationGroupIdentifier:);
    Method container = class_getInstanceMethod([NSFileManager class], containerSel);
    Method testContainer = class_getInstanceMethod(
        [NSFileManager class],
        @selector(keel_hostTestContainerURLForSecurityApplicationGroupIdentifier:));
    CHECK(testContainer != NULL);
    if (container != NULL && testContainer != NULL) {
        gKeelOriginalContainerURL = method_getImplementation(container);
        method_exchangeImplementations(container, testContainer);
    } else if (testContainer != NULL) {
        class_addMethod(
            [NSFileManager class], containerSel,
            method_getImplementation(testContainer), method_getTypeEncoding(testContainer));
    }
}

static const char *kMidA = "QkJCQkJCQkJCQkJCQkJCQg";
static const char *kMidB = "AAAAAAAAAAAAAAAAAAAAAA";
static const char *kMidC = "BBBBBBBBBBBBBBBBBBBBBB";

static void testArmRejectionClearsOldArmedAndCalibrationGate(void) {
    keel_app_badge_set_test_faults(KeelAppBadgeFaultNone);
    CHECK(keel_app_badge_ledger_reset_for_lifecycle());
    uint64_t generation = keel_app_badge_current_generation();
    CHECK(generation >= 1);
    CHECK(keel_app_badge_armed_generation() == 0);

    CHECK(keel_app_badge_arm_calibration(generation));
    CHECK(keel_app_badge_armed_generation() == generation);

    // Wrong generation rejection clears the older armed generation.
    CHECK(!keel_app_badge_arm_calibration(generation + 1));
    CHECK(keel_app_badge_armed_generation() == 0);

    // Generation zero rejection clears the older armed generation.
    CHECK(keel_app_badge_arm_calibration(generation));
    CHECK(keel_app_badge_armed_generation() == generation);
    CHECK(!keel_app_badge_arm_calibration(0));
    CHECK(keel_app_badge_armed_generation() == 0);

    // Marker rejection clears the older armed generation.
    CHECK(keel_app_badge_arm_calibration(generation));
    CHECK(keel_app_badge_set_shared_pending(true));
    CHECK(!keel_app_badge_arm_calibration(generation));
    CHECK(keel_app_badge_armed_generation() == 0);
    CHECK(keel_app_badge_has_blocking_markers());

    // A stale/unarmed calibration is rejected and never invokes the UI apply.
    __block NSUInteger applyCalls = 0;
    __block uint64_t applied = 0;
    CHECK(!keel_app_badge_calibrate_and_apply(9, generation, ^(uint64_t badge) {
        applyCalls++;
        applied = badge;
    }));
    CHECK(applyCalls == 0);
    CHECK(applied == 0);

    CHECK(keel_app_badge_cleanup_orphans());
    CHECK(!keel_app_badge_has_blocking_markers());
    CHECK(keel_app_badge_arm_calibration(generation));
    CHECK(keel_app_badge_armed_generation() == generation);
    printf("PASS arm-rejection-clears-old-armed-and-calibration-gate\n");
}

static void testNseActiveInactiveAndTombstoneFailClosed(void) {
    keel_app_badge_set_test_faults(KeelAppBadgeFaultNone);
    CHECK(keel_app_badge_ledger_reset_for_lifecycle());
    uint64_t generation = keel_app_badge_current_generation();
    CHECK(keel_app_badge_arm_calibration(generation));
    CHECK(keel_app_badge_armed_generation() == generation);

    __block NSUInteger applyCalls = 0;
    __block uint64_t applied = 0;
    KeelAppBadgeApplyBlock capture = ^(uint64_t badge) {
        applyCalls++;
        applied = badge;
    };

    // Calibration writes active=true and applies the authoritative count.
    CHECK(keel_app_badge_calibrate_and_apply(7, generation, capture));
    CHECK(applyCalls == 1 && applied == 7);
    uint64_t current = 0;
    CHECK(keel_app_badge_read_current(&current));
    CHECK(current == 7);

    // While active, NSE applies only the existing baseline (no increment).
    applyCalls = 0;
    applied = 0;
    CHECK(keel_app_badge_process_notification_mid(
              [NSString stringWithUTF8String:kMidA], capture) ==
          KeelAppBadgeNSEOutcomeUnchanged);
    CHECK(applyCalls == 1 && applied == 7);
    CHECK(keel_app_badge_read_current(&current));
    CHECK(current == 7);

    // Background/lock marks inactive while preserving the baseline; NSE then
    // increments once per new mid and is idempotent for a seen mid.
    CHECK(keel_app_badge_mark_inactive());
    CHECK(keel_app_badge_read_current(&current));
    CHECK(current == 7);
    applyCalls = 0;
    applied = 0;
    CHECK(keel_app_badge_process_notification_mid(
              [NSString stringWithUTF8String:kMidB], capture) ==
          KeelAppBadgeNSEOutcomeIncremented);
    CHECK(applyCalls == 1 && applied == 8);
    CHECK(keel_app_badge_read_current(&current));
    CHECK(current == 8);
    applyCalls = 0;
    applied = 0;
    CHECK(keel_app_badge_process_notification_mid(
              [NSString stringWithUTF8String:kMidB], capture) ==
          KeelAppBadgeNSEOutcomeUnchanged);
    CHECK(applyCalls == 1 && applied == 8);
    CHECK(keel_app_badge_read_current(&current));
    CHECK(current == 8);

    // Notifications blocked by shared pending: no ledger read/apply, no arm,
    // and mark-inactive refuses.
    CHECK(keel_app_badge_set_shared_pending(true));
    applyCalls = 0;
    applied = 0;
    CHECK(keel_app_badge_process_notification_mid(
              [NSString stringWithUTF8String:kMidC], capture) ==
          KeelAppBadgeNSEOutcomeFailClosed);
    CHECK(applyCalls == 0 && applied == 0);
    CHECK(!keel_app_badge_mark_inactive());
    CHECK(!keel_app_badge_arm_calibration(generation));
    CHECK(keel_app_badge_armed_generation() == 0);
    // V5-N2: cleanup of a blocking marker with a non-empty ledger retries a
    // full reset (new generation) and clears markers; the old generation is
    // no longer armable.
    CHECK(keel_app_badge_cleanup_orphans());
    uint64_t generationAfterCleanup = keel_app_badge_current_generation();
    CHECK(generationAfterCleanup != generation);
    CHECK(!keel_app_badge_has_blocking_markers());
    CHECK(keel_app_badge_armed_generation() == 0);
    CHECK(!keel_app_badge_arm_calibration(generation));
    CHECK(keel_app_badge_arm_calibration(generationAfterCleanup));
    generation = generationAfterCleanup;

    // Tombstone bump invalidates the old generation/armed latch immediately.
    keel_app_badge_write_tombstone_and_bump();
    CHECK(keel_app_badge_current_generation() != generation);
    CHECK(keel_app_badge_armed_generation() == 0);
    CHECK(keel_app_badge_has_blocking_markers());
    applyCalls = 0;
    CHECK(keel_app_badge_process_notification_mid(
              [NSString stringWithUTF8String:kMidA], capture) ==
          KeelAppBadgeNSEOutcomeFailClosed);
    CHECK(applyCalls == 0);
    CHECK(!keel_app_badge_arm_calibration(keel_app_badge_current_generation()));
    CHECK(keel_app_badge_armed_generation() == 0);

    // Next lifecycle reset clears markers and permits re-arming.
    CHECK(keel_app_badge_ledger_reset_for_lifecycle());
    uint64_t nextGeneration = keel_app_badge_current_generation();
    CHECK(nextGeneration != generation);
    CHECK(!keel_app_badge_has_blocking_markers());
    CHECK(keel_app_badge_arm_calibration(nextGeneration));
    CHECK(keel_app_badge_armed_generation() == nextGeneration);
    printf("PASS nse-active-inactive-tombstone-fail-closed\n");
}

static void testResetFailureKeepsFailClosedMarkers(void) {
    keel_app_badge_set_test_faults(KeelAppBadgeFaultNone);
    CHECK(keel_app_badge_ledger_reset_for_lifecycle());
    uint64_t generation = keel_app_badge_current_generation();
    CHECK(keel_app_badge_arm_calibration(generation));

    // F1/V5-N1: shared-pending write failure still installs fail-closed markers
    // and disables the old ledger; stale armed state is cleared.
    keel_app_badge_set_test_faults(KeelAppBadgeFaultWriteSharedPending);
    CHECK(!keel_app_badge_ledger_reset_for_lifecycle());
    CHECK(keel_app_badge_armed_generation() == 0);
    CHECK(keel_app_badge_has_blocking_markers());
    __block NSUInteger applyCalls = 0;
    CHECK(keel_app_badge_process_notification_mid(
              [NSString stringWithUTF8String:kMidA], ^(uint64_t badge) {
                (void)badge;
                applyCalls++;
              }) == KeelAppBadgeNSEOutcomeFailClosed);
    CHECK(applyCalls == 0);
    CHECK(!keel_app_badge_calibrate(9, generation));
    printf("PASS reset-fault-keeps-fail-closed-markers\n");
}

int main(int argc, const char *argv[]) {
    (void)argc;
    (void)argv;
    @autoreleasepool {
        NSString *dir = [NSTemporaryDirectory()
            stringByAppendingPathComponent:[NSString
                stringWithFormat:@"keel-app-badge-host-%d", (int)getpid()]];
        gKeelHostTestDir = dir;
        NSError *error = nil;
        [[NSFileManager defaultManager] removeItemAtPath:dir error:nil];
        CHECK([[NSFileManager defaultManager]
            createDirectoryAtPath:dir
              withIntermediateDirectories:YES
                     attributes:nil
                          error:&error]);
        if (error != nil) {
            fprintf(stderr, "FAIL temp dir: %s\n", error.description.UTF8String);
            return 1;
        }
        installHostTestSwizzles();
        testArmRejectionClearsOldArmedAndCalibrationGate();
        testNseActiveInactiveAndTombstoneFailClosed();
        testResetFailureKeepsFailClosedMarkers();
        [[NSFileManager defaultManager] removeItemAtPath:dir error:nil];
        if (gKeelFailures != 0) {
            fprintf(stderr, "AppBadgeLedgerHostTest: %d failure(s)\n", gKeelFailures);
            return 1;
        }
        printf("AppBadgeLedgerHostTest: all checks passed\n");
        return 0;
    }
}
