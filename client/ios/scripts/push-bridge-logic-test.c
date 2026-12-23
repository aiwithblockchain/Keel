// Host tests for the pure PushBridgeLogic.h helpers.
//
// Runtime boundary: PushBridge.mm's UNUserNotificationCenterDelegate and
// @synchronized wrapper require UIKit/UserNotifications and cannot execute on
// the host. Their NSString -> UTF-16/UTF-8 length and canonical-byte boundary
// is covered here via keel_push_mid_source_is_canonical; the ObjC++ bridge is
// syntax-checked with the iOS simulator SDK.
//
#include <stdio.h>
#include <string.h>

#include "PushBridgeLogic.h"

static int failures = 0;

#define CHECK(condition)                                                     \
    do {                                                                     \
        if (!(condition)) {                                                  \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #condition); \
            failures++;                                                      \
        }                                                                    \
    } while (0)

static void test_canonical_mid(void) {
    const char *valid = "QkJCQkJCQkJCQkJCQkJCQg";
    const char *other = "AAAAAAAAAAAAAAAAAAAAAA";
    const char *mixed = "abcDEF0123_-abcdefghij";
    const char *non_ascii = "\xC3\xA9" "AAAAAAAAAAAAAAAAAAAA";
    const char embedded_nul_with_suffix[] = "QkJCQkJCQkJCQkJCQkJCQg\0extra";
    const char embedded_nul_at_end[] = "QkJCQkJCQkJCQkJCQkJCQ\0";

    CHECK(!keel_push_is_canonical_mid(NULL));
    CHECK(!keel_push_is_canonical_mid(""));
    CHECK(!keel_push_is_canonical_mid("short"));
    CHECK(!keel_push_is_canonical_mid("QkJCQkJCQkJCQkJCQkJCQ"));
    CHECK(!keel_push_is_canonical_mid("QkJCQkJCQkJCQkJCQkJCQgA"));
    CHECK(!keel_push_is_canonical_mid("QkJCQkJCQkJCQkJCQkJCQ!"));
    CHECK(!keel_push_is_canonical_mid("QkJCQkJCQkJCQkJCQkJCQ="));
    CHECK(!keel_push_is_canonical_mid("QkJCQkJCQkJCQkJCQkJC Q"));
    CHECK(!keel_push_is_canonical_mid(non_ascii));
    CHECK(keel_push_is_canonical_mid(valid));
    CHECK(keel_push_is_canonical_mid(other));
    CHECK(keel_push_is_canonical_mid(mixed));

    CHECK(keel_push_is_canonical_mid_bytes(valid, 22));
    CHECK(!keel_push_is_canonical_mid_bytes(NULL, 22));
    CHECK(!keel_push_is_canonical_mid_bytes(valid, 0));
    CHECK(!keel_push_is_canonical_mid_bytes(valid, 21));
    CHECK(!keel_push_is_canonical_mid_bytes(valid, 23));
    CHECK(!keel_push_is_canonical_mid_bytes(embedded_nul_with_suffix, 28));
    CHECK(!keel_push_is_canonical_mid_bytes(embedded_nul_at_end, 22));
    CHECK(!keel_push_is_canonical_mid_bytes(non_ascii, 22));
}

static void test_mid_source_boundary(void) {
    const char *valid = "QkJCQkJCQkJCQkJCQkJCQg";
    const char *embedded_nul_at_end = "QkJCQkJCQkJCQkJCQkJCQ\0";
    const char *embedded_nul_with_suffix = "QkJCQkJCQkJCQkJCQkJCQg\0extra";

    CHECK(keel_push_mid_source_is_canonical(true, 22, 22, valid));
    CHECK(!keel_push_mid_source_is_canonical(false, 22, 22, valid));
    CHECK(!keel_push_mid_source_is_canonical(true, 21, 22, valid));
    CHECK(!keel_push_mid_source_is_canonical(true, 23, 22, valid));
    CHECK(!keel_push_mid_source_is_canonical(true, 22, 23, valid));
    CHECK(!keel_push_mid_source_is_canonical(true, 22, 22, NULL));
    CHECK(!keel_push_mid_source_is_canonical(true, 22, 22, embedded_nul_at_end));
    CHECK(!keel_push_mid_source_is_canonical(true, 28, 28, embedded_nul_with_suffix));
}

static void test_pending_wake_state(void) {
    const char *first = "QkJCQkJCQkJCQkJCQkJCQg";
    const char *latest = "AAAAAAAAAAAAAAAAAAAAAA";
    KeelPushWakeState state;
    bool has_mid = true;
    char mid[KEEL_PUSH_MID_BUFFER_SIZE] = "x";

    keel_push_wake_state_init(&state);
    CHECK(!keel_push_wake_state_take(&state, &has_mid, mid));
    CHECK(!has_mid);
    CHECK(mid[0] == '\0');

    keel_push_wake_state_record(&state, first);
    CHECK(keel_push_wake_state_take(&state, &has_mid, mid));
    CHECK(has_mid);
    CHECK(strcmp(mid, first) == 0);
    CHECK(!keel_push_wake_state_take(&state, &has_mid, mid));

    keel_push_wake_state_init(&state);
    keel_push_wake_state_record(&state, first);
    keel_push_wake_state_record(&state, latest);
    keel_push_wake_state_record(&state, NULL);
    keel_push_wake_state_record(&state, "invalid");
    CHECK(keel_push_wake_state_take(&state, &has_mid, mid));
    CHECK(has_mid);
    CHECK(strcmp(mid, latest) == 0);

    keel_push_wake_state_init(&state);
    keel_push_wake_state_record(&state, NULL);
    CHECK(keel_push_wake_state_take(&state, &has_mid, mid));
    CHECK(!has_mid);
    CHECK(mid[0] == '\0');

    keel_push_wake_state_init(&state);
    keel_push_wake_state_record(&state, "invalid");
    CHECK(keel_push_wake_state_take(&state, &has_mid, mid));
    CHECK(!has_mid);
    CHECK(mid[0] == '\0');
}

static void test_wake_action_decision(void) {
    const char *valid = "QkJCQkJCQkJCQkJCQkJCQg";
    const char embedded_nul_at_end[] = "QkJCQkJCQkJCQkJCQkJCQ\0";
    const char embedded_nul_with_suffix[] = "QkJCQkJCQkJCQkJCQkJCQg\0extra";
    KeelPushWakeDecision decision;

    decision = keel_push_wake_decide(true, valid, 22);
    CHECK(decision.signal);
    CHECK(decision.has_mid);
    CHECK(strcmp(decision.mid, valid) == 0);

    decision = keel_push_wake_decide(true, NULL, 0);
    CHECK(decision.signal);
    CHECK(!decision.has_mid);
    CHECK(decision.mid[0] == '\0');

    decision = keel_push_wake_decide(true, "invalid", 7);
    CHECK(decision.signal);
    CHECK(!decision.has_mid);
    CHECK(decision.mid[0] == '\0');

    decision = keel_push_wake_decide(true, embedded_nul_at_end, 22);
    CHECK(decision.signal);
    CHECK(!decision.has_mid);
    CHECK(decision.mid[0] == '\0');

    decision = keel_push_wake_decide(true, embedded_nul_with_suffix, 28);
    CHECK(decision.signal);
    CHECK(!decision.has_mid);
    CHECK(decision.mid[0] == '\0');

    decision = keel_push_wake_decide(false, valid, 22);
    CHECK(!decision.signal);
    CHECK(!decision.has_mid);
    CHECK(decision.mid[0] == '\0');

    decision = keel_push_wake_decide(false, NULL, 0);
    CHECK(!decision.signal);
    CHECK(!decision.has_mid);
}

static void test_clear_delivered_latch(void) {
    KeelPushClearDeliveredState state;
    keel_push_clear_delivered_state_init(&state);

    CHECK(!keel_push_clear_delivered_decide(NULL, true, true, true));
    keel_push_clear_delivered_state_init(NULL);
    keel_push_clear_delivered_state_rearm(NULL);

    // Background, cold start locked, onboarding/gate closed: never clear.
    CHECK(!keel_push_clear_delivered_decide(&state, false, true, true));
    CHECK(!keel_push_clear_delivered_decide(&state, true, false, true));
    CHECK(!keel_push_clear_delivered_decide(&state, true, true, false));
    CHECK(!keel_push_clear_delivered_decide(&state, false, false, false));

    // Ready entry clears once; staying ready (e.g. a new notification while
    // active + unlocked) must not clear again.
    CHECK(keel_push_clear_delivered_decide(&state, true, true, true));
    CHECK(!keel_push_clear_delivered_decide(&state, true, true, true));
    CHECK(!keel_push_clear_delivered_decide(&state, true, true, true));

    // Background re-arms; returning to a ready foreground clears once.
    CHECK(!keel_push_clear_delivered_decide(&state, false, true, true));
    CHECK(!keel_push_clear_delivered_decide(&state, false, true, true));
    CHECK(keel_push_clear_delivered_decide(&state, true, true, true));
    CHECK(!keel_push_clear_delivered_decide(&state, true, true, true));

    // Lock re-arms; unlocking to a ready app clears once.
    CHECK(!keel_push_clear_delivered_decide(&state, true, false, false));
    CHECK(keel_push_clear_delivered_decide(&state, true, true, true));
    CHECK(!keel_push_clear_delivered_decide(&state, true, true, true));

    // Soft lock / gate closed re-arms; unlock + gate open clears once.
    CHECK(!keel_push_clear_delivered_decide(&state, true, true, false));
    CHECK(keel_push_clear_delivered_decide(&state, true, true, true));
    CHECK(!keel_push_clear_delivered_decide(&state, true, true, true));

    // Explicit rearm lets the next ready entry clear again.
    keel_push_clear_delivered_state_rearm(&state);
    CHECK(keel_push_clear_delivered_decide(&state, true, true, true));
    CHECK(!keel_push_clear_delivered_decide(&state, true, true, true));
}

static void test_clear_delivered_generation(void) {
    KeelPushClearDeliveredState state;
    keel_push_clear_delivered_state_init(&state);
    CHECK(keel_push_clear_delivered_state_generation(&state) == 0);
    CHECK(keel_push_clear_delivered_state_generation(NULL) == 0);

    uint64_t generation = keel_push_clear_delivered_state_generation(&state);
    keel_push_clear_delivered_state_rearm(&state);
    CHECK(keel_push_clear_delivered_state_generation(&state) == generation + 1);

    // A rearm during gate evaluation makes the stale update a no-op: it must
    // neither clear nor set was_ready.
    CHECK(!keel_push_clear_delivered_decide_at(&state, generation, true, true, true));
    CHECK(!keel_push_clear_delivered_decide_at(&state, generation, true, true, true));

    // The fresh generation still clears exactly once.
    generation = keel_push_clear_delivered_state_generation(&state);
    CHECK(keel_push_clear_delivered_decide_at(&state, generation, true, true, true));
    CHECK(!keel_push_clear_delivered_decide_at(&state, generation, true, true, true));

    // Another rearm increments again; stale generation stays a no-op and the
    // next ready entry clears once.
    keel_push_clear_delivered_state_rearm(&state);
    CHECK(keel_push_clear_delivered_state_generation(&state) == generation + 1);
    CHECK(!keel_push_clear_delivered_decide_at(&state, generation, true, true, true));
    generation = keel_push_clear_delivered_state_generation(&state);
    CHECK(keel_push_clear_delivered_decide_at(&state, generation, true, true, true));
    CHECK(!keel_push_clear_delivered_decide_at(&state, generation, true, true, true));
    CHECK(!keel_push_clear_delivered_decide_at(NULL, generation, true, true, true));
}

static void test_clear_delivered_execute_check(void) {
    KeelPushClearDeliveredState state;
    keel_push_clear_delivered_state_init(&state);
    uint64_t generation = keel_push_clear_delivered_state_generation(&state);

    CHECK(!keel_push_clear_delivered_execute_if_current(NULL, generation));
    // No ready edge yet: the queued clear is not executable.
    CHECK(!keel_push_clear_delivered_execute_if_current(&state, generation));

    // Decide allows the clear; the queued main-thread block sees the same
    // ready edge and generation and may clear.
    CHECK(keel_push_clear_delivered_decide(&state, true, true, true));
    CHECK(keel_push_clear_delivered_execute_if_current(&state, generation));

    // A not-ready update clears was_ready without a rearm; the queued clear
    // must not run.
    CHECK(!keel_push_clear_delivered_decide(&state, true, true, false));
    CHECK(!keel_push_clear_delivered_execute_if_current(&state, generation));

    // A fresh ready edge schedules again and is executable.
    CHECK(keel_push_clear_delivered_decide(&state, true, true, true));
    CHECK(keel_push_clear_delivered_execute_if_current(&state, generation));

    // A lock/soft-lock/erase/background rearm after scheduling advances the
    // generation, so the queued clear is skipped.
    keel_push_clear_delivered_state_rearm(&state);
    CHECK(!keel_push_clear_delivered_execute_if_current(&state, generation));

    // The next ready entry captures the fresh generation and clears once.
    generation = keel_push_clear_delivered_state_generation(&state);
    CHECK(keel_push_clear_delivered_decide_at(&state, generation, true, true, true));
    CHECK(keel_push_clear_delivered_execute_if_current(&state, generation));
    CHECK(!keel_push_clear_delivered_decide_at(&state, generation, true, true, true));
}

int main(void) {
    test_canonical_mid();
    test_mid_source_boundary();
    test_pending_wake_state();
    test_wake_action_decision();
    test_clear_delivered_latch();
    test_clear_delivered_generation();
    test_clear_delivered_execute_check();
    if (failures != 0) {
        fprintf(stderr, "push_bridge_logic_test: %d failure(s)\n", failures);
        return 1;
    }
    printf("push_bridge_logic_test: ok\n");
    return 0;
}
