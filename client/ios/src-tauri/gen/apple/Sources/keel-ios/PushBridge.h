#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Early launch hook: installs and retains the UNUserNotificationCenter delegate
// before UIApplicationMain finishes launching. Safe to call more than once.
void keel_push_install_delegate(void);

// Adds the APNs callbacks to the current UIApplication delegate via
// class_addMethod. Safe from any thread: non-main calls dispatch to the main
// queue before installing.
void keel_push_install_app_delegate_methods(void);

// Wake callback receives a canonical 22-char message id for a notification
// tap, or NULL for foreground delivery / notifications without a valid mid.
// The pointer is valid only while the callback runs; payloads are never logged.
typedef void (*KeelPushWakeCallback)(const char *message_id);
void keel_push_set_wake_handler(KeelPushWakeCallback handler);

// Shared no-argument callback for token and permission-change signals.
typedef void (*KeelPushCallback)(void);

// Token callback is invoked after a new APNs device token is cached in memory.
// The token bytes never cross this callback; Rust reads them via
// keel_push_copy_token.
void keel_push_set_token_handler(KeelPushCallback handler);

// Permission-change callback is invoked after the cached UNAuthorizationStatus
// actually changes (asynchronous refresh, prompt result or blocking read). If
// a change happened before the handler was registered, it is replayed once.
void keel_push_set_permission_handler(KeelPushCallback handler);

// Cached UNAuthorizationStatus (0 notDetermined, 1 denied, 2 authorized,
// 3 provisional, 4 ephemeral), or -1 while unknown/unavailable. Returns the
// last asynchronously refreshed value immediately and never blocks or prompts.
int32_t keel_push_permission_status(void);

// Schedules an asynchronous getNotificationSettings read that updates the
// permission cache (main-queue dispatched when called off-main). Called at
// startup/foreground/active, after permission requests, after registration and
// from the Rust attach hook; never blocks.
void keel_push_refresh_permission(void);

// Fresh blocking UNAuthorizationStatus read with a bounded timeout. For the
// explicit enable worker only; never call from the synchronous status path or
// the main thread. Returns -1 on timeout/unavailable.
int32_t keel_push_permission_status_blocking(void);

// Presents the system notification permission prompt and returns 2 when
// granted, 1 when denied, -2 when the bounded wait times out (the late
// completion still updates the permission cache), or -1 on error. Only called
// from the explicit push_set_enabled(true) path while permission is
// undetermined.
int32_t keel_push_request_permission(void);

// Dispatches registerForRemoteNotifications to the main queue. Returns 0 when
// the call was scheduled/handled, -1 when unavailable.
int32_t keel_push_register_remote(void);

// Copies the in-memory APNs token bytes into buffer (at most capacity bytes).
// Returns the byte count, or 0 when no token exists or it does not fit.
// Never logs or persists the token.
size_t keel_push_copy_token(uint8_t *buffer, size_t capacity);

// Reads the current delivered-notification clear latch generation. Call before
// evaluating the gate; any rearm in between makes the later update stale.
uint64_t keel_push_delivered_clear_generation(void);

// Returns true when the generation still matches (no rearm since scheduling).
// The main-queue clear block checks this immediately before removing delivered
// notifications so a post-schedule lock/soft lock/erase/background skips it.
bool keel_push_delivered_clear_execute_if_current(uint64_t generation);

// Updates the delivered-notification clear latch. On a ready entry edge
// (active + unlocked + gate ready) removes all delivered notifications for
// this app on the main queue after re-checking UIApplicationStateActive.
// Returns true when this call crossed the ready edge (clear scheduled).
// A stale generation (rearm happened after the snapshot) is ignored.
// Never prompts, sets no badge, never logs and ignores API/permission limits.
bool keel_push_update_delivered_clear(
    bool app_active,
    bool unlocked,
    bool gate_ready,
    uint64_t generation
);

// Re-arms the delivered-notification clear latch (background, lock, soft lock,
// erase, invalidation) so the next ready entry clears once. No UI work/logging.
void keel_push_rearm_delivered_clear(void);

#ifdef __cplusplus
}
#endif
