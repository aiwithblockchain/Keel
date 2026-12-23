package com.huaxia.keel

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailabilityLight
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.concurrent.atomic.AtomicBoolean

internal data class ClickDecision(
    val wake: Boolean,
    val marker: String?,
    val mid: String?,
)

internal const val PENDING_WAKE_TTL_MS = 10 * 60 * 1000L
internal const val KEY_WAKE_PENDING = "wake_pending"
internal const val KEY_WAKE_PENDING_MID = "wake_pending_mid"
internal const val KEY_WAKE_PENDING_AT = "wake_pending_at"
internal const val KEY_TOKEN_REFRESH_PENDING = "token_refresh_pending"
internal const val KEY_LAST_WAKE_MARKER = "last_wake_marker"
internal const val MAX_WAKE_MARKER_LENGTH = 512

internal interface PushPrefsEditor {
    fun putBoolean(key: String, value: Boolean)
    fun putString(key: String, value: String)
    fun putLong(key: String, value: Long)
    fun remove(key: String)
    fun apply()
}

internal interface PushPrefs {
    fun getBoolean(key: String, defaultValue: Boolean): Boolean
    fun getString(key: String, defaultValue: String?): String?
    fun getLong(key: String, defaultValue: Long): Long
    fun edit(block: (PushPrefsEditor) -> Unit)
}

internal data class PendingWakeRecord(
    val pending: Boolean,
    val mid: String?,
    val queuedAt: Long,
)

internal fun consumePendingWakeRecord(record: PendingWakeRecord, now: Long): String? {
    if (!record.pending) return null
    val age = now - record.queuedAt
    if (record.queuedAt <= 0L || age < 0L || age > PENDING_WAKE_TTL_MS) return ""
    return KeelPushDecision.isCanonicalMid(record.mid) ?: ""
}

/** Reads once, clears once, then resolves the wake id (null = no wake, "" = refresh only). */
internal fun consumePendingWakeOnce(
    read: () -> PendingWakeRecord,
    clear: () -> Unit,
    now: Long,
): String? {
    val record = read()
    clear()
    return consumePendingWakeRecord(record, now)
}

/**
 * Pure push decisions kept free of Android framework calls so host JUnit tests
 * can exercise click-marker handling, foreground suppression and token policy.
 */
internal object KeelPushDecision {
    internal val WAKE_MARKER_KEYS = listOf(
        "google.message_id",
        "gcm.message_id",
        "google.sent_time",
    )
    internal const val MESSAGE_ID_KEY = "mid"
    private val MESSAGE_ID_PATTERN = Regex("^[A-Za-z0-9_-]{22}$")

    fun isCanonicalMid(value: Any?): String? {
        val text = value as? String ?: return null
        return text.takeIf { MESSAGE_ID_PATTERN.matches(it) }
    }

    fun isHistoryReplay(flags: Int): Boolean =
        (flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0

    fun isWakeClick(extras: Map<String, Any?>): Boolean {
        return WAKE_MARKER_KEYS.any { key ->
            val value = extras[key]
            value != null && value.toString().isNotEmpty()
        }
    }

    /**
     * Consumes the FCM click markers and optional message id from [extras],
     * always removing both so a replay cannot emit a second wake. The mid is
     * returned only when it is a canonical 22-char base64url message id.
     */
    fun consumeClick(extras: MutableMap<String, Any?>): ClickDecision {
        val wake = isWakeClick(extras)
        val marker = wakeMarker(extras)
        val mid = isCanonicalMid(extras[MESSAGE_ID_KEY])
        for (key in WAKE_MARKER_KEYS) {
            extras.remove(key)
        }
        extras.remove(MESSAGE_ID_KEY)
        return ClickDecision(wake = wake, marker = marker, mid = mid)
    }

    /**
     * Consumes the FCM click markers from [extras] and returns true when the
     * intent was a notification click. Markers are always removed so a replay
     * of the same intent cannot emit a second wake.
     */
    fun consumeWakeClick(extras: MutableMap<String, Any?>): Boolean =
        consumeClick(extras).wake

    fun shouldSuppressBanner(isForeground: Boolean): Boolean = isForeground

    fun backgroundSystemNotificationExpected(
        isForeground: Boolean,
        hasNotificationPayload: Boolean,
    ): Boolean = !isForeground && hasNotificationPayload

    fun pushAvailable(isGmsAvailable: Boolean, firebaseReady: Boolean): Boolean =
        isGmsAvailable && firebaseReady

    fun canRequestToken(isAvailable: Boolean, permissionGranted: Boolean): Boolean =
        isAvailable && permissionGranted

    fun wakeMarker(extras: Map<String, Any?>): String? {
        return WAKE_MARKER_KEYS.firstNotNullOfOrNull { key ->
            extras[key]?.toString()?.takeIf { it.isNotEmpty() }
        }
    }

    fun shouldWakeForMarker(marker: String?, consumedMarker: String?): Boolean =
        !marker.isNullOrEmpty() && marker != consumedMarker

    fun usableToken(isAvailable: Boolean, cachedToken: String?): String? =
        if (isAvailable && !cachedToken.isNullOrEmpty()) cachedToken else null
}

internal fun writePendingWake(prefs: PushPrefs, mid: String?, now: Long) {
    try {
        val canonical = KeelPushDecision.isCanonicalMid(mid)
        prefs.edit { editor ->
            editor.putBoolean(KEY_WAKE_PENDING, true)
            editor.putLong(KEY_WAKE_PENDING_AT, now)
            if (canonical != null) {
                editor.putString(KEY_WAKE_PENDING_MID, canonical)
            } else {
                editor.remove(KEY_WAKE_PENDING_MID)
            }
        }
    } catch (_: Throwable) {
        // Fail closed: no click wake when neither path is available.
    }
}

internal fun consumePendingWakeFrom(prefs: PushPrefs, now: Long): String? {
    return try {
        consumePendingWakeOnce(
            read = {
                PendingWakeRecord(
                    pending = prefs.getBoolean(KEY_WAKE_PENDING, false),
                    mid = prefs.getString(KEY_WAKE_PENDING_MID, null),
                    queuedAt = prefs.getLong(KEY_WAKE_PENDING_AT, 0L),
                )
            },
            clear = {
                try {
                    prefs.edit { editor ->
                        editor.remove(KEY_WAKE_PENDING)
                        editor.remove(KEY_WAKE_PENDING_MID)
                        editor.remove(KEY_WAKE_PENDING_AT)
                    }
                } catch (_: Throwable) {
                    // Best effort cleanup; the wake result is still returned.
                }
            },
            now = now,
        )
    } catch (_: Throwable) {
        null
    }
}

internal fun consumedWakeMarker(prefs: PushPrefs): String? {
    return try {
        prefs.getString(KEY_LAST_WAKE_MARKER, null)
    } catch (_: Throwable) {
        null
    }
}

internal fun rememberWakeMarker(prefs: PushPrefs, marker: String) {
    val bounded = marker.take(MAX_WAKE_MARKER_LENGTH)
    try {
        prefs.edit { editor -> editor.putString(KEY_LAST_WAKE_MARKER, bounded) }
    } catch (_: Throwable) {
        // Fail soft: the live intent markers are still cleared below.
    }
}

internal fun clearClickExtras(removeExtra: (String) -> Unit) {
    for (key in KeelPushDecision.WAKE_MARKER_KEYS + KeelPushDecision.MESSAGE_ID_KEY) {
        try {
            removeExtra(key)
        } catch (_: Throwable) {
            // Best effort click-extra cleanup.
        }
    }
}

/**
 * Pure click state machine: consumes markers/mid, clears extras, dedupes the
 * consumed marker, wakes Rust, and falls back to private pending storage when
 * the JNI wake throws. The wake callback runs only after extras are cleared
 * and the marker is remembered; pending storage is written only on failure.
 */
internal fun handleClickIntentWith(
    flags: Int,
    extras: MutableMap<String, Any?>?,
    clearExtras: () -> Unit,
    prefs: PushPrefs,
    wake: (String) -> Unit,
    now: Long,
) {
    if (KeelPushDecision.isHistoryReplay(flags)) {
        extras?.let { map ->
            KeelPushDecision.wakeMarker(map)?.let { marker ->
                rememberWakeMarker(prefs, marker)
            }
        }
        clearExtras()
        return
    }
    if (extras == null) return
    val decision = KeelPushDecision.consumeClick(extras)
    clearExtras()
    if (!decision.wake) return
    val consumed = consumedWakeMarker(prefs)
    if (!KeelPushDecision.shouldWakeForMarker(decision.marker, consumed)) return
    if (decision.marker != null) {
        rememberWakeMarker(prefs, decision.marker)
    }
    try {
        wake(decision.mid.orEmpty())
    } catch (_: Throwable) {
        writePendingWake(prefs, decision.mid, now)
    }
}

private class SharedPreferencesPushPrefs(
    private val open: () -> SharedPreferences,
) : PushPrefs {
    private val prefs: SharedPreferences by lazy { open() }

    override fun getBoolean(key: String, defaultValue: Boolean): Boolean =
        prefs.getBoolean(key, defaultValue)

    override fun getString(key: String, defaultValue: String?): String? =
        prefs.getString(key, defaultValue)

    override fun getLong(key: String, defaultValue: Long): Long =
        prefs.getLong(key, defaultValue)

    override fun edit(block: (PushPrefsEditor) -> Unit) {
        val editor = prefs.edit()
        val wrapper =
            object : PushPrefsEditor {
                override fun putBoolean(key: String, value: Boolean) {
                    editor.putBoolean(key, value)
                }

                override fun putString(key: String, value: String) {
                    editor.putString(key, value)
                }

                override fun putLong(key: String, value: Long) {
                    editor.putLong(key, value)
                }

                override fun remove(key: String) {
                    editor.remove(key)
                }

                override fun apply() {
                    editor.apply()
                }
            }
        block(wrapper)
        wrapper.apply()
    }
}

/**
 * Native-side FCM token cache and JNI entry points.
 *
 * The token is stored only in app-private SharedPreferences + memory so the
 * Rust platform can read it back through JNI while the app intent is disabled
 * or notification permission is lost (unregistration retry needs it). It is
 * never logged, sent to JavaScript, or placed in an event payload.
 */
object KeelPush {
    private const val RUNTIME_PREFS = "keel.push.runtime"
    private const val KEY_TOKEN = "token"

    @Volatile
    private var cachedToken: String? = null
    private val tokenFetchInFlight = AtomicBoolean(false)

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(RUNTIME_PREFS, Context.MODE_PRIVATE)

    private fun store(context: Context): PushPrefs =
        SharedPreferencesPushPrefs { prefs(context) }

    private fun gmsAvailable(context: Context): Boolean {
        return try {
            GoogleApiAvailabilityLight.getInstance().isGooglePlayServicesAvailable(context) ==
                ConnectionResult.SUCCESS
        } catch (_: Throwable) {
            false
        }
    }

    private fun firebaseReady(): Boolean {
        return try {
            FirebaseApp.getInstance()
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun notificationGranted(context: Context): Boolean {
        return try {
            KeelPlatform.notificationPermission(context).startsWith("granted|")
        } catch (_: Throwable) {
            false
        }
    }

    private fun loadCachedToken(context: Context): String? {
        cachedToken?.let { return it }
        val stored = try {
            prefs(context).getString(KEY_TOKEN, null)
        } catch (_: Throwable) {
            null
        }
        if (!stored.isNullOrEmpty()) {
            cachedToken = stored
            return stored
        }
        return null
    }

    /**
     * True only when Google Play services is usable and Firebase has been
     * initialized (a real google-services.json was compiled in). Any failure
     * fails closed so callers map to PUSH_UNAVAILABLE without crashing.
     */
    @JvmStatic
    fun isAvailable(context: Context): Boolean {
        return try {
            KeelPushDecision.pushAvailable(gmsAvailable(context), firebaseReady())
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Read-only cached OS token for Rust `PushRegistrar::current_token()`.
     * Fails closed unless both GMS and Firebase are ready: GMS present but
     * Firebase unready (e.g. no google-services.json) must not surface a stale
     * cached token. Never prompts or triggers registration/network.
     */
    @JvmStatic
    fun currentToken(context: Context): String? {
        return try {
            val available = isAvailable(context)
            KeelPushDecision.usableToken(available, loadCachedToken(context))
        } catch (_: Throwable) {
            null
        }
    }

    /** Stores an FCM-issued token without logging it; safe on any thread. */
    @JvmStatic
    fun recordToken(context: Context, token: String) {
        if (token.isEmpty()) return
        cachedToken = token
        try {
            prefs(context).edit().putString(KEY_TOKEN, token).apply()
        } catch (_: Throwable) {
            // Memory cache still serves the current process; fail soft.
        }
    }

    /**
     * Calls Rust's internal `on_push_token_refreshed()` hook. If the native
     * library is not loaded (e.g. a background FCM-only process) the pending
     * flag is consumed by Rust setup on the next app launch.
     */
    @JvmStatic
    fun notifyTokenRefreshed(context: Context) {
        try {
            nativePushTokenRefreshed()
        } catch (_: Throwable) {
            try {
                prefs(context).edit().putBoolean(KEY_TOKEN_REFRESH_PENDING, true).apply()
            } catch (_: Throwable) {
                // Fail closed: token remains cached for the next sync trigger.
            }
        }
    }

    /**
     * Requests the FCM token when permission is already granted. Never
     * prompts for notification permission and never throws into Rust. The
     * token result is delivered asynchronously via [recordToken] +
     * [notifyTokenRefreshed]; Rust then reads it through [currentToken].
     */
    @JvmStatic
    fun ensureRegistered(context: Context) {
        try {
            if (!KeelPushDecision.canRequestToken(isAvailable(context), notificationGranted(context))) {
                return
            }
            if (!tokenFetchInFlight.compareAndSet(false, true)) {
                return
            }
            val appContext = context.applicationContext
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                try {
                    if (task.isSuccessful) {
                        val token = task.result
                        if (!token.isNullOrEmpty()) {
                            recordToken(appContext, token)
                            notifyTokenRefreshed(appContext)
                        }
                    }
                } catch (_: Throwable) {
                    // Fail closed; a later trigger or onNewToken retries.
                } finally {
                    tokenFetchInFlight.set(false)
                }
            }
        } catch (_: Throwable) {
            tokenFetchInFlight.set(false)
        }
    }

    /**
     * Handles a notification click intent: consumes markers and the optional
     * message id, clears them from the intent to prevent replay, and wakes
     * Rust through JNI. The wake payload never carries notification content
     * or addresses; only a canonical 22-char random message id may ride along.
     */
    private fun intentExtrasMap(intent: Intent): HashMap<String, Any?>? {
        val extras = intent.extras ?: return null
        val map = HashMap<String, Any?>()
        for (key in extras.keySet()) {
            map[key] = extras.get(key)
        }
        return map
    }

    @JvmStatic
    fun handleClickIntent(context: Context, intent: Intent?) {
        if (intent == null) return
        try {
            val map = intentExtrasMap(intent)
            // A task relaunched from recents/history can carry the original
            // notification launch intent; remember its marker as consumed,
            // clear markers and mid, and never replay it.
            handleClickIntentWith(
                flags = intent.flags,
                extras = map,
                clearExtras = { clearClickExtras { key -> intent.removeExtra(key) } },
                prefs = store(context),
                wake = { mid -> nativePushWake(mid) },
                now = System.currentTimeMillis(),
            )
        } catch (_: Throwable) {
            // Click handling must never crash the Activity.
        }
    }

    @JvmStatic
    fun consumePendingWake(context: Context): String? {
        return try {
            consumePendingWakeFrom(store(context), System.currentTimeMillis())
        } catch (_: Throwable) {
            null
        }
    }

    @JvmStatic
    fun consumePendingTokenRefresh(context: Context): Boolean {
        return consumePendingFlag(context, KEY_TOKEN_REFRESH_PENDING)
    }

    private fun consumePendingFlag(context: Context, key: String): Boolean {
        return try {
            val prefs = prefs(context)
            val pending = prefs.getBoolean(key, false)
            if (pending) {
                prefs.edit().remove(key).apply()
            }
            pending
        } catch (_: Throwable) {
            false
        }
    }

    external fun nativePushTokenRefreshed()

    external fun nativePushWake(mid: String)
}

internal fun handleMessageReceivedWith(
    isForeground: Boolean,
    hasNotificationPayload: Boolean,
    wake: () -> Unit,
) {
    if (KeelPushDecision.shouldSuppressBanner(isForeground)) {
        try {
            wake()
        } catch (_: Throwable) {
            // Foreground refresh wake is best-effort; JNI unavailability must not crash.
        }
        return
    }
    KeelPushDecision.backgroundSystemNotificationExpected(
        isForeground,
        hasNotificationPayload,
    )
}

/**
 * FCM entry point declared in AndroidManifest with exported=false. Background
 * notification payloads are displayed by FCM itself with the generic server
 * strings; foreground messages arrive here, suppress the system banner, and
 * emit a refresh-only push-wake (no local notification is ever built).
 */
class KeelPushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        try {
            val context = applicationContext
            KeelPush.recordToken(context, token)
            KeelPush.notifyTokenRefreshed(context)
        } catch (_: Throwable) {
            // Fail closed: token refresh errors must never crash the service.
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        try {
            val foreground = KeelPlatform.isForeground()
            handleMessageReceivedWith(
                isForeground = foreground,
                hasNotificationPayload = message.notification != null,
                wake = { KeelPush.nativePushWake("") },
            )
        } catch (_: Throwable) {
            // Suppression and fail-soft delivery handling must not throw.
        }
    }
}
