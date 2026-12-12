package com.huaxia.keel

import android.content.Context
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Periodic cache cleanup (S7 design §6.1/§9).
 *
 * The worker runs on WorkManager's schedule — Doze may delay it, and the
 * system may start a fresh process to run it — so it must stay lightweight:
 * it clears only the kernel view subtree through the kernel's pure helper,
 * loads no vault, opens no database, reads no settings and touches no shell
 * directory. Received display copies and orphans are handled at start or on
 * resume by the Rust core.
 */
class KeelCacheWorker(
    context: Context,
    params: WorkerParameters,
) : Worker(context, params) {
    override fun doWork(): Result =
        try {
            if (nativeRunKernelCleanup(applicationContext)) Result.success() else Result.retry()
        } catch (_: Throwable) {
            Result.retry()
        }

    companion object {
        init {
            // WorkManager can start this process before Tauri activity code;
            // the generated `Rust` object is not guaranteed to have loaded the
            // library yet, so load it here as well (idempotent per process).
            System.loadLibrary("keel_android_lib")
        }

        @JvmStatic
        external fun nativeRunKernelCleanup(context: Context): Boolean
    }
}

/** One unique WorkManager job, re-armed with REPLACE when the interval changes. */
object KeelCache {
    private const val WORK_NAME = "keel-cache-cleanup"

    @JvmStatic
    fun schedule(context: Context, interval: String) {
        val days = when (interval) {
            "weekly" -> 7L
            "monthly" -> 30L
            else -> 1L
        }
        val request = PeriodicWorkRequest
            .Builder(KeelCacheWorker::class.java, days, TimeUnit.DAYS)
            .build()
        val work = WorkManager.getInstance(context)
        work.cancelUniqueWork(WORK_NAME)
        work.enqueueUniquePeriodicWork(WORK_NAME, ExistingPeriodicWorkPolicy.REPLACE, request)
    }
}
