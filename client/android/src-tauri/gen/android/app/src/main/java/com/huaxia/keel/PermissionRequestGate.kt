package com.huaxia.keel

import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/** How long a system permission dialog may block its worker thread. */
internal const val PERMISSION_TIMEOUT_S: Long = 120L

/** How long a caller waits for the one permission slot before giving up. */
internal const val PERMISSION_BUSY_WAIT_MS: Long = 2_000L

/**
 * Serializes runtime permission prompts. WryActivity answers through one
 * result slot, so only one system dialog may be up at a time; a caller that
 * cannot enter within the wait answers its own "busy" value instead of
 * queueing a second dialog.
 *
 * A semaphore, not a lock: there is no reentrancy, so the same thread asking
 * twice while it holds the gate must fail like any other caller. Waiting may
 * only happen on a worker thread (the Rust command threads and the recorder
 * thread); never on the UI thread.
 */
internal class PermissionRequestGate {
    private val semaphore = Semaphore(1)

    /** True when this caller now holds the gate and must [leave] it. */
    fun tryEnter(timeoutMs: Long): Boolean {
        return try {
            semaphore.tryAcquire(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
    }

    fun leave() {
        semaphore.release()
    }
}

/** Result of one bounded system permission prompt wait. */
internal sealed class PermissionPromptOutcome {
    data class Answered(val granted: Boolean) : PermissionPromptOutcome()

    object TimedOut : PermissionPromptOutcome()

    object Unavailable : PermissionPromptOutcome()
}

/** Raw status returned to Rust when a prompt timed out with a late answer pending. */
internal const val PERMISSION_PROMPT_TIMED_OUT_RAW = "timedOut|0"

/** Raw status used when a prompt could not run or failed to launch. */
internal const val PERMISSION_PROMPT_UNKNOWN_RAW = "unknown|0"

/** How long the timeout race waits for a callback that already claimed the slot. */
internal const val PERMISSION_RESULT_SETTLE_MS: Long = 2_000L

internal fun permissionRequestRaw(
    outcome: PermissionPromptOutcome,
    readState: () -> String,
): String = when (outcome) {
    is PermissionPromptOutcome.Answered -> readState()
    PermissionPromptOutcome.TimedOut -> PERMISSION_PROMPT_TIMED_OUT_RAW
    PermissionPromptOutcome.Unavailable -> PERMISSION_PROMPT_UNKNOWN_RAW
}

/**
 * Process-wide prompt bookkeeping. There is one active prompt at a time, but a
 * prompt that times out may still be answered later by the system dialog; its
 * permission name stays in [lateNames] until that answer arrives so the result
 * still updates the persisted permission markers. Activity recreation does not
 * reset this state; the recreated launcher routes its callback here.
 */
internal class PermissionPromptTracker {
    internal class Pending(
        val name: String,
        val onResult: (Boolean) -> Unit,
    ) {
        var granted: Boolean? = null
    }

    internal class Delivery(
        val permissionName: String,
        val granted: Boolean,
        val pending: Pending?,
    )

    private val lock = Any()
    private var active: Pending? = null
    private val lateNames = mutableSetOf<String>()

    fun start(name: String, onResult: (Boolean) -> Unit): Pending {
        val pending = Pending(name, onResult)
        synchronized(lock) { active = pending }
        return pending
    }

    fun fail(pending: Pending): Boolean =
        synchronized(lock) {
            if (active === pending) {
                active = null
                true
            } else {
                false
            }
        }

    /**
     * Returns true when the wait expired with this prompt still active: the
     * prompt becomes a late-answer candidate. Returns false when a result or
     * launch failure already claimed the slot; callers then read its outcome.
     */
    fun timeout(pending: Pending): Boolean =
        synchronized(lock) {
            if (active === pending) {
                active = null
                lateNames.add(pending.name)
                true
            } else {
                false
            }
        }

    fun outcomeOf(pending: Pending): PermissionPromptOutcome =
        synchronized(lock) {
            pending.granted?.let { PermissionPromptOutcome.Answered(it) }
                ?: PermissionPromptOutcome.Unavailable
        }

    /**
     * Routes one launcher answer. An active prompt wins over a late marker for
     * the same permission; otherwise a matching late permission consumes the
     * result without disturbing a different active prompt. Unrelated answers
     * return null.
     */
    fun deliver(grants: Map<String, Boolean>): Delivery? =
        synchronized(lock) {
            val current = active
            if (current != null && grants.containsKey(current.name)) {
                val granted = grants[current.name] == true
                current.granted = granted
                active = null
                lateNames.remove(current.name)
                Delivery(current.name, granted, current)
            } else {
                val lateName = grants.keys.firstOrNull { it in lateNames }
                if (lateName != null) {
                    lateNames.remove(lateName)
                    Delivery(lateName, grants[lateName] == true, null)
                } else {
                    null
                }
            }
        }
}
