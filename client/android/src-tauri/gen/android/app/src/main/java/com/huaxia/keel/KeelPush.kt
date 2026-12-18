package com.huaxia.keel

import android.content.Context
import android.content.Intent
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailabilityLight
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.concurrent.atomic.AtomicBoolean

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

    fun isWakeClick(extras: Map<String, Any?>): Boolean {
        return WAKE_MARKER_KEYS.any { key ->
            val value = extras[key]
            value != null && value.toString().isNotEmpty()
        }
    }

    /**
     * Consumes the FCM click markers from [extras] and returns true when the
     * intent was a notification click. Markers are always removed so a replay
     * of the same intent cannot emit a second wake.
     */
    fun consumeWakeClick(extras: MutableMap<String, Any?>): Boolean {
        val wake = isWakeClick(extras)
        for (key in WAKE_MARKER_KEYS) {
            extras.remove(key)
        }
        return wake
    }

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
    private const val KEY_WAKE_PENDING = "wake_pending"
    private const val KEY_TOKEN_REFRESH_PENDING = "token_refresh_pending"
    private const val KEY_LAST_WAKE_MARKER = "last_wake_marker"
    private const val MAX_WAKE_MARKER_LENGTH = 512

    @Volatile
    private var cachedToken: String? = null
    private val tokenFetchInFlight = AtomicBoolean(false)

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(RUNTIME_PREFS, Context.MODE_PRIVATE)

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
     * Handles a notification click intent: consumes markers, clears them from
     * the intent to prevent replay, and wakes Rust through JNI. The wake
     * payload never carries notification content or identifiers.
     */
    private fun clearClickMarkers(intent: Intent) {
        for (key in KeelPushDecision.WAKE_MARKER_KEYS) {
            try {
                intent.removeExtra(key)
            } catch (_: Throwable) {
                // Best effort marker cleanup.
            }
        }
    }

    private fun consumedWakeMarker(context: Context): String? {
        return try {
            prefs(context).getString(KEY_LAST_WAKE_MARKER, null)
        } catch (_: Throwable) {
            null
        }
    }

    private fun rememberWakeMarker(context: Context, marker: String) {
        val bounded = marker.take(MAX_WAKE_MARKER_LENGTH)
        try {
            prefs(context).edit().putString(KEY_LAST_WAKE_MARKER, bounded).apply()
        } catch (_: Throwable) {
            // Fail soft: the live intent markers are still cleared below.
        }
    }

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
            // clear markers, and never replay it.
            if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
                map?.let { extras ->
                    KeelPushDecision.wakeMarker(extras)?.let { marker ->
                        rememberWakeMarker(context, marker)
                    }
                }
                clearClickMarkers(intent)
                return
            }
            if (map == null) {
                return
            }
            val marker = KeelPushDecision.wakeMarker(map)
            val wake = KeelPushDecision.consumeWakeClick(map)
            clearClickMarkers(intent)
            if (!wake) return
            val consumed = consumedWakeMarker(context)
            if (!KeelPushDecision.shouldWakeForMarker(marker, consumed)) {
                return
            }
            if (marker != null) {
                rememberWakeMarker(context, marker)
            }
            try {
                nativePushWake()
            } catch (_: Throwable) {
                try {
                    prefs(context).edit().putBoolean(KEY_WAKE_PENDING, true).apply()
                } catch (_: Throwable) {
                    // Fail closed: no click wake when neither path is available.
                }
            }
        } catch (_: Throwable) {
            // Click handling must never crash the Activity.
        }
    }

    @JvmStatic
    fun consumePendingWake(context: Context): Boolean {
        return consumePendingFlag(context, KEY_WAKE_PENDING)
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

    external fun nativePushWake()
}

/**
 * FCM entry point declared in AndroidManifest with exported=false. Background
 * notification payloads are displayed by FCM itself with the generic server
 * strings; foreground messages arrive here and are deliberately suppressed
 * (no local notification is ever built).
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
            if (KeelPushDecision.shouldSuppressBanner(foreground)) {
                return
            }
            // Background notification payloads use FCM's generic system
            // notification. Data-only messages (none sent by Keel) never get
            // local content rendering; consume the decision explicitly.
            if (!KeelPushDecision.backgroundSystemNotificationExpected(
                    foreground,
                    message.notification != null,
                )
            ) {
                return
            }
        } catch (_: Throwable) {
            // Suppression and fail-soft delivery handling must not throw.
        }
    }
}
