#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef __cplusplus
extern "C" {
#endif

#define KEEL_PUSH_MID_LENGTH 22
#define KEEL_PUSH_MID_BUFFER_SIZE (KEEL_PUSH_MID_LENGTH + 1)

// Canonical 22-char base64url message id (`^[A-Za-z0-9_-]{22}$`) over an
// explicit byte length. Rejects NULL, embedded NULs, non-ASCII bytes, and any
// other length; never relies on NUL termination.
static inline bool keel_push_is_canonical_mid_bytes(const char *value, size_t length) {
    if (value == NULL || length != KEEL_PUSH_MID_LENGTH) {
        return false;
    }
    for (size_t index = 0; index < length; index++) {
        unsigned char character = (unsigned char)value[index];
        bool allowed = (character >= 'A' && character <= 'Z') ||
                       (character >= 'a' && character <= 'z') ||
                       (character >= '0' && character <= '9') || character == '-' || character == '_';
        if (!allowed) {
            return false;
        }
    }
    return true;
}

static inline bool keel_push_is_canonical_mid(const char *value) {
    if (value == NULL) {
        return false;
    }
    return keel_push_is_canonical_mid_bytes(value, strlen(value));
}

// Pure boundary for the delegate's userInfo["mid"] value: type check,
// NSString UTF-16 length, UTF-8 byte length, then canonical bytes. This
// matches the previous NSString.length == 22 check and rejects embedded NULs.
static inline bool keel_push_mid_source_is_canonical(
    bool is_string,
    size_t utf16_length,
    size_t utf8_length,
    const char *utf8_bytes
) {
    if (!is_string) {
        return false;
    }
    if (utf16_length != KEEL_PUSH_MID_LENGTH || utf8_length != KEEL_PUSH_MID_LENGTH) {
        return false;
    }
    return keel_push_is_canonical_mid_bytes(utf8_bytes, utf8_length);
}

// In-memory pending wake state used while no native handler is installed.
// A valid mid replaces the previous one; an absent/invalid mid never clears a
// valid pending mid.
typedef struct {
    bool pending;
    bool has_mid;
    char mid[KEEL_PUSH_MID_BUFFER_SIZE];
} KeelPushWakeState;

static inline void keel_push_wake_state_init(KeelPushWakeState *state) {
    if (state != NULL) {
        memset(state, 0, sizeof(*state));
    }
}

static inline void keel_push_wake_state_record(KeelPushWakeState *state, const char *mid) {
    if (state == NULL) {
        return;
    }
    state->pending = true;
    if (keel_push_is_canonical_mid(mid)) {
        memcpy(state->mid, mid, KEEL_PUSH_MID_LENGTH);
        state->mid[KEEL_PUSH_MID_LENGTH] = '\0';
        state->has_mid = true;
    }
}

// Takes the pending wake exactly once for a late handler.
static inline bool keel_push_wake_state_take(
    KeelPushWakeState *state,
    bool *out_has_mid,
    char out_mid[KEEL_PUSH_MID_BUFFER_SIZE]
) {
    if (state == NULL || !state->pending) {
        if (out_has_mid != NULL) {
            *out_has_mid = false;
        }
        if (out_mid != NULL) {
            out_mid[0] = '\0';
        }
        return false;
    }
    state->pending = false;
    bool has_mid = state->has_mid;
    if (out_has_mid != NULL) {
        *out_has_mid = has_mid;
    }
    if (out_mid != NULL) {
        if (has_mid) {
            memcpy(out_mid, state->mid, KEEL_PUSH_MID_BUFFER_SIZE);
        } else {
            out_mid[0] = '\0';
        }
    }
    state->has_mid = false;
    state->mid[0] = '\0';
    return true;
}

// Notification response decision: only the default action signals a wake and
// only a canonical mid is carried; non-default actions never take the mid.
typedef struct {
    bool signal;
    bool has_mid;
    char mid[KEEL_PUSH_MID_BUFFER_SIZE];
} KeelPushWakeDecision;

static inline KeelPushWakeDecision keel_push_wake_decide(
    bool is_default_action,
    const char *raw_mid,
    size_t raw_mid_length
) {
    KeelPushWakeDecision decision;
    memset(&decision, 0, sizeof(decision));
    if (!is_default_action) {
        return decision;
    }
    decision.signal = true;
    if (keel_push_is_canonical_mid_bytes(raw_mid, raw_mid_length)) {
        memcpy(decision.mid, raw_mid, KEEL_PUSH_MID_LENGTH);
        decision.mid[KEEL_PUSH_MID_LENGTH] = '\0';
        decision.has_mid = true;
    }
    return decision;
}

// Delivered-notification clear latch. A ready entry (active + unlocked + gate
// ready) clears once; staying ready does not clear again; any not-ready state
// re-arms the latch for the next entry.
typedef struct {
    bool was_ready;
    uint64_t generation;
} KeelPushClearDeliveredState;

static inline void keel_push_clear_delivered_state_init(KeelPushClearDeliveredState *state) {
    if (state != NULL) {
        state->was_ready = false;
        state->generation = 0;
    }
}

static inline void keel_push_clear_delivered_state_rearm(KeelPushClearDeliveredState *state) {
    if (state != NULL) {
        state->was_ready = false;
        state->generation++;
    }
}

static inline uint64_t keel_push_clear_delivered_state_generation(
    const KeelPushClearDeliveredState *state
) {
    return state == NULL ? 0 : state->generation;
}

static inline bool keel_push_clear_delivered_decide(
    KeelPushClearDeliveredState *state,
    bool app_active,
    bool unlocked,
    bool gate_ready
) {
    if (state == NULL) {
        return false;
    }
    bool ready = app_active && unlocked && gate_ready;
    if (!ready) {
        state->was_ready = false;
        return false;
    }
    if (state->was_ready) {
        return false;
    }
    state->was_ready = true;
    return true;
}

// Generation-checked decide: a stale evaluation (any rearm happened since the
// snapshot) is ignored so it cannot re-set the latch after a concurrent rearm.
static inline bool keel_push_clear_delivered_decide_at(
    KeelPushClearDeliveredState *state,
    uint64_t generation,
    bool app_active,
    bool unlocked,
    bool gate_ready
) {
    if (state == NULL || state->generation != generation) {
        return false;
    }
    return keel_push_clear_delivered_decide(state, app_active, unlocked, gate_ready);
}

// Main-queue execution check: a rearm after scheduling invalidates the queued
// clear, and a not-ready update clears was_ready; either skips the queued clear.
static inline bool keel_push_clear_delivered_execute_if_current(
    const KeelPushClearDeliveredState *state,
    uint64_t generation
) {
    return state != NULL && state->was_ready && state->generation == generation;
}

#ifdef __cplusplus
}
#endif
