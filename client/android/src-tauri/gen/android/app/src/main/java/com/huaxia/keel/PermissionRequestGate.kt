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
