package com.huaxia.keel

import android.app.Activity
import android.content.ContentResolver
import android.content.Context
import android.database.ContentObserver
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

internal const val VOICE_ROUTE_FAILED_UNAVAILABLE = "unavailable"
internal const val VOICE_ROUTE_FAILED_SESSION = "session"
internal const val VOICE_ROUTE_FAILED_ROUTE = "route"
internal const val VOICE_ROUTE_FAILED_OTHER = "other"

internal fun hasBuiltInEarpiece(deviceTypes: List<Int>): Boolean =
    deviceTypes.contains(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)

/**
 * Classifies the highest-priority external output as "wired", "bluetooth",
 * "car" or "none". Priority is wired > bluetooth > car:
 * - wired: physically cabled outputs — headsets/headphones/USB and line or
 *   display outputs (LINE_ANALOG, AUX_LINE, HDMI, HDMI_ARC), which are
 *   fixed-wired sinks.
 * - bluetooth: wireless personal audio — A2DP, SCO, BLE headsets/speakers
 *   (API 31+) and hearing aids (HEARING_AID, API 28+).
 * - car: TYPE_BUS (automotive audio bus); Bluetooth car kits fall under
 *   bluetooth, matching the contract ruling.
 */
internal fun classifyExternalRoute(
    deviceTypes: List<Int>,
    sdkInt: Int = Build.VERSION.SDK_INT,
): String {
    val wired = deviceTypes.any { type ->
        type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
            type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
            type == AudioDeviceInfo.TYPE_USB_HEADSET ||
            type == AudioDeviceInfo.TYPE_LINE_ANALOG ||
            type == AudioDeviceInfo.TYPE_AUX_LINE ||
            type == AudioDeviceInfo.TYPE_HDMI ||
            type == AudioDeviceInfo.TYPE_HDMI_ARC
    }
    if (wired) {
        return "wired"
    }
    val bluetooth = deviceTypes.any { type ->
        type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
            type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
            (sdkInt >= Build.VERSION_CODES.P && type == AudioDeviceInfo.TYPE_HEARING_AID) ||
            (sdkInt >= Build.VERSION_CODES.S &&
                (type == AudioDeviceInfo.TYPE_BLE_HEADSET || type == AudioDeviceInfo.TYPE_BLE_SPEAKER))
    }
    if (bluetooth) {
        return "bluetooth"
    }
    if (deviceTypes.contains(AudioDeviceInfo.TYPE_BUS)) {
        return "car"
    }
    return "none"
}

internal enum class VoiceRoutePlanKind {
    APPLY_LOCAL,
    APPLY_EXTERNAL,
    FAIL,
}

internal data class VoiceRoutePlan(
    val kind: VoiceRoutePlanKind,
    val appliedRoute: String,
    val external: String,
    val reason: String? = null,
)

internal fun planVoiceRoute(
    route: String,
    hasEarpiece: Boolean,
    external: String,
    foreground: Boolean,
): VoiceRoutePlan = when {
    route != "earpiece" && route != "speaker" ->
        VoiceRoutePlan(VoiceRoutePlanKind.FAIL, "none", external, VOICE_ROUTE_FAILED_UNAVAILABLE)
    !foreground ->
        VoiceRoutePlan(VoiceRoutePlanKind.FAIL, "none", external, VOICE_ROUTE_FAILED_SESSION)
    external != "none" ->
        VoiceRoutePlan(VoiceRoutePlanKind.APPLY_EXTERNAL, "external", external)
    route == "earpiece" && !hasEarpiece ->
        VoiceRoutePlan(VoiceRoutePlanKind.FAIL, "none", external, VOICE_ROUTE_FAILED_UNAVAILABLE)
    else ->
        VoiceRoutePlan(VoiceRoutePlanKind.APPLY_LOCAL, route, "none")
}

internal fun encodeSetRouteReply(plan: VoiceRoutePlan): String =
    if (plan.kind == VoiceRoutePlanKind.FAIL) {
        "FAIL|${plan.reason}|${plan.appliedRoute}|${plan.external}"
    } else {
        "OK|${plan.appliedRoute}|${plan.external}"
    }

internal fun encodeVoiceCapabilities(
    supported: Boolean,
    formFactor: String,
    hasEarpiece: Boolean,
    hasProximity: Boolean,
    external: String,
    audible: Boolean,
): String =
    listOf(
        if (supported) "1" else "0",
        formFactor,
        if (hasEarpiece) "1" else "0",
        if (hasProximity) "1" else "0",
        external,
        if (audible) "1" else "0",
    ).joinToString("|")

/**
 * Audible means the media stream can actually make sound: only media volume
 * at zero or the media stream muted count. Ringer mode and non-ALL DND
 * filters do not silence the media stream (they only silence ringtones or
 * notifications), so they must not produce a false "muted" hint.
 */
internal fun audibilityFrom(
    mediaVolume: Int,
    streamMuted: Boolean,
): Boolean = !streamMuted && mediaVolume > 0

/** Emits audibility only when it differs from the last emitted value. */
internal class AudibilityTracker {
    private var last: Boolean? = null

    /** Clears the baseline so the next sample is always emitted (new session). */
    fun stop() {
        last = null
    }

    /** Returns the new value when it changed, or null when unchanged. */
    fun onSample(audible: Boolean): Boolean? {
        if (last == audible) {
            return null
        }
        last = audible
        return audible
    }
}

internal const val AUDIBILITY_POLL_INTERVAL_MS = 500L

/**
 * Generation gate for the session audibility polling loop. Some OEMs (e.g.
 * Samsung) leave the `volume_music` Settings value stale when the media
 * stream volume is changed to 0 via AudioManager, so a ContentObserver alone
 * misses dynamic mute; a bounded main-thread poll re-reads the real
 * AudioManager stream state while a session is active. `stop()` invalidates
 * any in-flight tick token so late callbacks cannot emit or reschedule.
 */
internal class AudibilityPoller(
    val intervalMs: Long = AUDIBILITY_POLL_INTERVAL_MS,
) {
    private var active = false
    private var generation = 0L

    val isActive: Boolean get() = active

    fun start(): Long {
        active = true
        generation += 1
        return generation
    }

    fun stop() {
        active = false
        generation += 1
    }

    fun shouldRun(token: Long): Boolean = active && token == generation
}

/** Shell-forced stops emit suspended once per active session; explicit release never does. */
internal fun shouldEmitSuspended(wasActive: Boolean, emitSuspended: Boolean): Boolean =
    wasActive && emitSuspended

/** Defensive release before MediaRecorder takes the audio path; never throws. */
internal fun releaseVoiceRouteForRecording(release: () -> Unit = { KeelVoiceRoute.release() }) {
    try {
        release()
    } catch (_: Throwable) {}
}

internal data class ExternalDisconnectPlan(
    val fallbackRoute: String,
    val emitRouteApplied: Boolean,
    val emitRouteFailed: Boolean,
)

/** What to emit/do when the last external device disconnects. */
internal fun planExternalDisconnect(
    hasEarpiece: Boolean,
    sessionActive: Boolean,
    localApplied: Boolean,
): ExternalDisconnectPlan {
    val fallback = if (hasEarpiece) "earpiece" else "speaker"
    return when {
        !sessionActive -> ExternalDisconnectPlan(fallback, emitRouteApplied = true, emitRouteFailed = false)
        localApplied -> ExternalDisconnectPlan(fallback, emitRouteApplied = true, emitRouteFailed = false)
        else -> ExternalDisconnectPlan(fallback, emitRouteApplied = false, emitRouteFailed = true)
    }
}

internal enum class VoiceFocusChangeKind {
    LOSS_PERMANENT,
    LOSS_TRANSIENT,
    GAIN,
    IGNORE,
}

/**
 * Only real losses interrupt the voice session. LOSS_TRANSIENT_CAN_DUCK is
 * ignored: the WebView's own <audio> element requests
 * GAIN_TRANSIENT_MAY_DUCK as USAGE_MEDIA while playing, which reaches this
 * listener as CAN_DUCK; treating it as an interruption would tear down the
 * communication route (clearCommunicationDevice / MODE_NORMAL) and send the
 * track back to the speaker. Playback just keeps going under the system's
 * ducking rules.
 */
internal fun classifyFocusChange(change: Int): VoiceFocusChangeKind =
    when (change) {
        AudioManager.AUDIOFOCUS_LOSS -> VoiceFocusChangeKind.LOSS_PERMANENT
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> VoiceFocusChangeKind.LOSS_TRANSIENT
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> VoiceFocusChangeKind.IGNORE
        AudioManager.AUDIOFOCUS_GAIN -> VoiceFocusChangeKind.GAIN
        else -> VoiceFocusChangeKind.IGNORE
    }

internal fun shouldBeginInterruption(
    interruptionActive: Boolean,
    sessionActive: Boolean,
    activeRoute: String?,
): Boolean = !interruptionActive && (sessionActive || activeRoute != null)

/** Permanent loss drops our focus request; transient loss waits for GAIN. */
internal fun focusChangeAbandonsFocus(change: Int): Boolean =
    classifyFocusChange(change) == VoiceFocusChangeKind.LOSS_PERMANENT

/** Whether this focus change releases the route and emits interruption began. */
internal fun focusChangeTearsDownSession(
    change: Int,
    interruptionActive: Boolean,
    sessionActive: Boolean,
    activeRoute: String?,
): Boolean {
    val kind = classifyFocusChange(change)
    if (kind != VoiceFocusChangeKind.LOSS_PERMANENT && kind != VoiceFocusChangeKind.LOSS_TRANSIENT) {
        return false
    }
    return shouldBeginInterruption(interruptionActive, sessionActive, activeRoute)
}

/** setMode() can be silently rejected (missing permission); confirm by read-back. */
internal fun communicationModeConfirmed(mode: Int): Boolean =
    mode == AudioManager.MODE_IN_COMMUNICATION

internal const val PROXIMITY_IGNORE_INITIAL_MS = 500L
internal const val PROXIMITY_DEBOUNCE_MS = 120L
internal const val PROXIMITY_MAX_WAIT_MS = 250L
internal const val PROXIMITY_WAKE_LOCK_TAG = "keel:voice-proximity"
internal const val PROXIMITY_WAKE_LOCK_TIMEOUT_MS = 30 * 60 * 1000L

/**
 * Near means the sensor reported a value below its maximum range (0 is near,
 * maxRange itself is far). Missing/multi-value events and a non-positive,
 * non-finite or NaN maximum range/value are treated as far.
 */
internal fun isNearProximityEvent(values: FloatArray, maxRange: Float): Boolean {
    if (values.size != 1) {
        return false
    }
    val value = values[0]
    if (!value.isFinite() || !maxRange.isFinite() || maxRange <= 0f) {
        return false
    }
    return value < maxRange
}

/**
 * Proximity sensing registration rule. Deliberately independent of which local
 * route is active: with manual speaker output the UI still wants sensing (near
 * blanks the screen and the UI switches to earpiece). Requires an active voice
 * session, foreground handset with a proximity sensor, and no external device.
 */
internal fun shouldEnableProximity(
    active: Boolean,
    hasEarpiece: Boolean,
    hasProximitySensor: Boolean,
    external: String,
    foreground: Boolean,
    sessionActive: Boolean,
    activeRoute: String?,
): Boolean =
    active &&
        hasEarpiece &&
        hasProximitySensor &&
        external == "none" &&
        foreground &&
        sessionActive &&
        activeRoute != null

/**
 * Proximity edge gate with a fake-clock-friendly API: ignores samples during
 * the initial settle window after enable, debounces by requiring the sample to
 * stay unchanged for [debounceMs], caps total pending time at [maxWaitMs] from
 * the first pending sample so continuous sensor reports cannot defer forever,
 * and drops repeats of the confirmed state. The first confirmed far is silent
 * (it only establishes the baseline); the first confirmed near is emitted.
 */
internal class ProximityGate(
    private val ignoreInitialMs: Long = PROXIMITY_IGNORE_INITIAL_MS,
    private val debounceMs: Long = PROXIMITY_DEBOUNCE_MS,
    private val maxWaitMs: Long = PROXIMITY_MAX_WAIT_MS,
) {
    private var enabledAtMs = -1L
    private var pendingNear: Boolean? = null
    private var pendingAtMs = 0L
    private var pendingSinceMs = 0L
    private var confirmedNear: Boolean? = null
    private var active = false

    val isActive: Boolean get() = active

    fun enable(nowMs: Long) {
        active = true
        enabledAtMs = nowMs
        pendingNear = null
        pendingAtMs = 0L
        pendingSinceMs = 0L
        confirmedNear = null
    }

    fun disable() {
        active = false
        enabledAtMs = -1L
        pendingNear = null
        pendingAtMs = 0L
        pendingSinceMs = 0L
        confirmedNear = null
    }

    /** Returns true when the caller should (re)schedule the pending deadline. */
    fun onSample(nowMs: Long, near: Boolean): Boolean {
        if (!active) {
            return false
        }
        if (nowMs - enabledAtMs < ignoreInitialMs) {
            return false
        }
        if (pendingNear == null) {
            pendingSinceMs = nowMs
        }
        pendingNear = near
        pendingAtMs = nowMs
        return true
    }

    /** Absolute time at which the pending sample must be resolved, or null. */
    fun deadlineMs(): Long? {
        if (!active || pendingNear == null) {
            return null
        }
        return minOf(pendingAtMs + debounceMs, pendingSinceMs + maxWaitMs)
    }

    /** Returns the newly confirmed near/far state, or null when nothing changes. */
    fun onDebounceElapsed(nowMs: Long): Boolean? {
        if (!active) {
            return null
        }
        val candidate = pendingNear ?: return null
        val debounceReady = nowMs >= pendingAtMs + debounceMs
        val maxWaitReady = nowMs >= pendingSinceMs + maxWaitMs
        if (!debounceReady && !maxWaitReady) {
            return null
        }
        pendingNear = null
        if (confirmedNear == null) {
            confirmedNear = candidate
            return if (candidate) true else null
        }
        if (candidate == confirmedNear) {
            return null
        }
        confirmedNear = candidate
        return candidate
    }
}

/**
 * Android voice output routing: AudioManager route/focus control, external
 * device observation and proximity screen blanking for the voice playback
 * contract in packages/contracts/src/voiceRoute.ts. Main-thread state; JNI
 * entry points marshal onto the main looper and wait bounded for the answer.
 */
object KeelVoiceRoute {
    private const val WAIT_TIMEOUT_MS = 2_000L
    private val mainHandler = Handler(Looper.getMainLooper())

    private var audioManager: AudioManager? = null
    private var focusRequest: AudioFocusRequest? = null
    private var hasFocus = false
    private var interruptionActive = false
    private var sessionActive = false
    private var activeRoute: String? = null
    private var activeExternal: String = "none"
    private var deviceCallback: AudioDeviceCallback? = null
    private var proximityRequested = false
    private var proximityActive = false
    private val proximityGate = ProximityGate()
    private var proximitySensorManager: SensorManager? = null
    private var proximityListener: SensorEventListener? = null
    private var proximityPowerManager: PowerManager? = null
    private var proximityWakeLock: PowerManager.WakeLock? = null
    private var proximityPendingRunnable: Runnable? = null
    private var audibilityObserver: ContentObserver? = null
    private var audibilityResolver: ContentResolver? = null
    private var audibilityMonitoring = false
    private var audibilityPollRunnable: Runnable? = null
    private var audibilityPollToken = 0L
    private val audibilityPoller = AudibilityPoller()
    private val audibilityTracker = AudibilityTracker()

    @JvmStatic
    fun capabilities(context: Context): String =
        try {
            val audio = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            if (audio == null) {
                encodeVoiceCapabilities(false, "tablet", false, false, "none", true)
            } else {
                val types = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
                val hasEarpiece = hasBuiltInEarpiece(types)
                val sensors = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
                val hasProximity =
                    try {
                        sensors?.getDefaultSensor(Sensor.TYPE_PROXIMITY) != null
                    } catch (_: Throwable) {
                        false
                    }
                encodeVoiceCapabilities(
                    supported = true,
                    formFactor = if (hasEarpiece) "handset" else "tablet",
                    hasEarpiece = hasEarpiece,
                    hasProximity = hasProximity,
                    external = classifyExternalRoute(types),
                    audible = readAudible(audio),
                )
            }
        } catch (_: Throwable) {
            encodeVoiceCapabilities(false, "tablet", false, false, "none", true)
        }

    @JvmStatic
    fun setRoute(route: String): String {
        if (isMainThread()) {
            return setRouteOnMain(route)
        }
        var reply = "FAIL|$VOICE_ROUTE_FAILED_OTHER|none|none"
        val latch = CountDownLatch(1)
        mainHandler.post {
            try {
                reply = setRouteOnMain(route)
            } catch (_: Throwable) {
                reply = "FAIL|$VOICE_ROUTE_FAILED_OTHER|none|none"
            } finally {
                latch.countDown()
            }
        }
        return try {
            if (latch.await(WAIT_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                reply
            } else {
                "FAIL|$VOICE_ROUTE_FAILED_OTHER|none|none"
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            "FAIL|$VOICE_ROUTE_FAILED_OTHER|none|none"
        }
    }

    @JvmStatic
    fun setProximity(active: Boolean): String {
        if (isMainThread()) {
            setProximityOnMain(active)
        } else {
            val latch = CountDownLatch(1)
            mainHandler.post {
                try {
                    setProximityOnMain(active)
                } finally {
                    latch.countDown()
                }
            }
            try {
                latch.await(WAIT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        return "OK"
    }

    @JvmStatic
    fun release(): String {
        if (isMainThread()) {
            releaseOnMain(emitSuspended = false)
        } else {
            val latch = CountDownLatch(1)
            mainHandler.post {
                try {
                    releaseOnMain(emitSuspended = false)
                } finally {
                    latch.countDown()
                }
            }
            try {
                latch.await(WAIT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        return "OK"
    }

    /** Called from KeelPlatform on Activity resume; keeps external observation live. */
    @JvmStatic
    fun onAppForegrounded() {
        if (isMainThread()) {
            onAppForegroundedOnMain()
        } else {
            mainHandler.post { onAppForegroundedOnMain() }
        }
    }

    /** Shell-forced stop (background/lock/recreate): release audio, then suspended. */
    @JvmStatic
    fun onAppBackgrounded() {
        if (isMainThread()) {
            releaseOnMain(emitSuspended = true)
        } else {
            mainHandler.post { releaseOnMain(emitSuspended = true) }
        }
    }

    /** Activity teardown: release audio and stop external observation. */
    @JvmStatic
    fun onAppDetached() {
        if (isMainThread()) {
            onAppDetachedOnMain()
        } else {
            mainHandler.post { onAppDetachedOnMain() }
        }
    }

    private fun onAppDetachedOnMain() {
        releaseOnMain(emitSuspended = false)
        stopProximityOnMain()
        unregisterDeviceCallback(audioManager)
        audioManager = null
        activeExternal = "none"
    }

    private fun onAppForegroundedOnMain() {
        val audio =
            KeelPlatform.activity()?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                ?: return
        audioManager = audio
        if (sessionActive) {
            reevaluateAudibility(audio)
        }
        val types =
            try {
                audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
            } catch (_: Throwable) {
                return
            }
        val external = classifyExternalRoute(types)
        if (deviceCallback == null) {
            activeExternal = external
            registerDeviceCallback(audio)
            return
        }
        if (external != activeExternal) {
            activeExternal = external
            applyExternalChange(audio, types, external)
        }
    }

    private fun setRouteOnMain(route: String): String {
        val activity = KeelPlatform.activity()
        val audio = activity?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val types =
            try {
                audio?.getDevices(AudioManager.GET_DEVICES_OUTPUTS)?.map { it.type } ?: emptyList()
            } catch (_: Throwable) {
                emptyList()
            }
        val external = classifyExternalRoute(types)
        if (activity == null || audio == null || !KeelPlatform.isForeground()) {
            return encodeSetRouteReply(
                VoiceRoutePlan(VoiceRoutePlanKind.FAIL, "none", external, VOICE_ROUTE_FAILED_SESSION),
            )
        }
        val hasEarpiece = hasBuiltInEarpiece(types)
        val plan = planVoiceRoute(route, hasEarpiece, external, foreground = true)
        if (plan.kind == VoiceRoutePlanKind.FAIL) {
            return encodeSetRouteReply(plan)
        }
        if (!ensureFocus(audio)) {
            return encodeSetRouteReply(
                VoiceRoutePlan(VoiceRoutePlanKind.FAIL, "none", external, VOICE_ROUTE_FAILED_ROUTE),
            )
        }
        audioManager = audio
        activeExternal = external
        if (plan.kind == VoiceRoutePlanKind.APPLY_EXTERNAL) {
            stopForcedRoute(audio)
            registerDeviceCallback(audio)
            activeRoute = "external"
            sessionActive = true
            proximityRequested = false
            stopProximityOnMain()
            startAudibilityMonitor(audio)
            return encodeSetRouteReply(plan)
        }
        if (!applyLocalRoute(audio, plan.appliedRoute)) {
            releaseOnMain(emitSuspended = false)
            return encodeSetRouteReply(
                VoiceRoutePlan(VoiceRoutePlanKind.FAIL, "none", external, VOICE_ROUTE_FAILED_ROUTE),
            )
        }
        registerDeviceCallback(audio)
        activeRoute = plan.appliedRoute
        sessionActive = true
        syncProximityOnMain()
        startAudibilityMonitor(audio)
        return encodeSetRouteReply(plan)
    }

    /**
     * Media-volume/mute observation while a voice session is active. The
     * volume_music Settings URI is notified on AOSP/Pixel volume changes;
     * some OEMs do not notify it for stream mute, so audibility is also
     * re-evaluated on route changes, device callbacks and foreground resume.
     * Anything unreadable falls back to audible = true (best effort per
     * contract).
     */
    private fun startAudibilityMonitor(audio: AudioManager) {
        if (audibilityMonitoring) {
            reevaluateAudibility(audio)
            return
        }
        audibilityMonitoring = true
        // Every active session reports its current truth once: the value may
        // have changed while paused/idle and the UI only tracks events after
        // its one-time capabilities read.
        audibilityTracker.stop()
        audibilityPollToken = audibilityPoller.start()
        scheduleAudibilityPoll()
        val activity = KeelPlatform.activity()
        if (activity != null) {
            val observer =
                object : ContentObserver(mainHandler) {
                    override fun onChange(selfChange: Boolean) {
                        onAudibilitySignal()
                    }

                    override fun onChange(selfChange: Boolean, uri: Uri?) {
                        onAudibilitySignal()
                    }
                }
            try {
                val resolver = activity.contentResolver
                resolver.registerContentObserver(Settings.System.getUriFor("volume_music"), false, observer)
                audibilityResolver = resolver
                audibilityObserver = observer
            } catch (_: Throwable) {
                audibilityResolver = null
                audibilityObserver = null
            }
        }
        reevaluateAudibility(audio)
    }

    private fun scheduleAudibilityPoll() {
        audibilityPollRunnable?.let { mainHandler.removeCallbacks(it) }
        val token = audibilityPollToken
        val runnable = Runnable { onAudibilityPollTick(token) }
        audibilityPollRunnable = runnable
        mainHandler.postDelayed(runnable, audibilityPoller.intervalMs)
    }

    private fun onAudibilityPollTick(token: Long) {
        if (!audibilityMonitoring || !audibilityPoller.shouldRun(token)) {
            return
        }
        audioManager?.let { reevaluateAudibility(it) }
        scheduleAudibilityPoll()
    }

    private fun stopAudibilityMonitor() {
        val observer = audibilityObserver
        val resolver = audibilityResolver
        audibilityObserver = null
        audibilityResolver = null
        audibilityMonitoring = false
        audibilityPoller.stop()
        audibilityPollToken = 0L
        audibilityPollRunnable?.let { mainHandler.removeCallbacks(it) }
        audibilityPollRunnable = null
        audibilityTracker.stop()
        if (observer != null) {
            try {
                resolver?.unregisterContentObserver(observer)
            } catch (_: Throwable) {}
        }
    }

    private fun onAudibilitySignal() {
        val audio = audioManager ?: return
        reevaluateAudibility(audio)
    }

    private fun reevaluateAudibility(audio: AudioManager) {
        val audible = readAudible(audio)
        val changed = audibilityTracker.onSample(audible) ?: return
        emit("audibility", if (changed) "audible" else "muted")
    }

    private fun setProximityOnMain(active: Boolean) {
        proximityRequested = active
        syncProximityOnMain()
    }

    private fun syncProximityOnMain() {
        if (!proximityRequested) {
            stopProximityOnMain()
            return
        }
        val activity = KeelPlatform.activity()
        val audio = activity?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val sensorManager = activity?.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
        val sensor =
            try {
                sensorManager?.getDefaultSensor(Sensor.TYPE_PROXIMITY)
            } catch (_: Throwable) {
                null
            }
        if (activity == null || sensorManager == null || sensor == null) {
            stopProximityOnMain()
            return
        }
        val types =
            try {
                audio?.getDevices(AudioManager.GET_DEVICES_OUTPUTS)?.map { it.type } ?: emptyList()
            } catch (_: Throwable) {
                emptyList()
            }
        val allowed =
            shouldEnableProximity(
                active = true,
                hasEarpiece = hasBuiltInEarpiece(types),
                hasProximitySensor = true,
                external = classifyExternalRoute(types),
                foreground = KeelPlatform.isForeground(),
                sessionActive = sessionActive,
                activeRoute = activeRoute,
            )
        if (!allowed) {
            stopProximityOnMain()
            return
        }
        if (proximityActive) {
            return
        }
        startProximityOnMain(activity, sensorManager, sensor)
    }

    private fun startProximityOnMain(
        activity: Activity,
        sensorManager: SensorManager,
        sensor: Sensor,
    ) {
        proximityGate.enable(SystemClock.uptimeMillis())
        val listener =
            object : SensorEventListener {
                override fun onSensorChanged(event: SensorEvent?) {
                    val values = event?.values ?: return
                    if (!proximityActive) {
                        return
                    }
                    val near = isNearProximityEvent(values, sensor.maximumRange)
                    onProximitySample(SystemClock.uptimeMillis(), near)
                }

                override fun onAccuracyChanged(changed: Sensor?, accuracy: Int) {}
            }
        try {
            sensorManager.registerListener(listener, sensor, SensorManager.SENSOR_DELAY_NORMAL, mainHandler)
        } catch (_: Throwable) {
            proximityGate.disable()
            return
        }
        proximitySensorManager = sensorManager
        proximityListener = listener
        proximityPowerManager = activity.getSystemService(Context.POWER_SERVICE) as? PowerManager
        proximityActive = true
    }

    private fun onProximitySample(nowMs: Long, near: Boolean) {
        if (!proximityActive || !proximityGate.onSample(nowMs, near)) {
            return
        }
        val deadline = proximityGate.deadlineMs() ?: return
        proximityPendingRunnable?.let { mainHandler.removeCallbacks(it) }
        val runnable = Runnable { onProximityDebounce() }
        proximityPendingRunnable = runnable
        mainHandler.postDelayed(runnable, (deadline - nowMs).coerceAtLeast(0L))
    }

    private fun onProximityDebounce() {
        proximityPendingRunnable = null
        if (!proximityActive) {
            return
        }
        val confirmed = proximityGate.onDebounceElapsed(SystemClock.uptimeMillis()) ?: return
        if (confirmed) {
            acquireProximityWakeLock()
            emit("proximity", "near")
        } else {
            releaseProximityWakeLock()
            emit("proximity", "far")
        }
    }

    private fun acquireProximityWakeLock() {
        if (proximityWakeLock != null) {
            return
        }
        val power = proximityPowerManager ?: return
        try {
            val lock = power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, PROXIMITY_WAKE_LOCK_TAG)
            lock.setReferenceCounted(false)
            lock.acquire(PROXIMITY_WAKE_LOCK_TIMEOUT_MS)
            proximityWakeLock = lock
        } catch (_: Throwable) {}
    }

    private fun releaseProximityWakeLock() {
        val lock = proximityWakeLock ?: return
        proximityWakeLock = null
        try {
            if (lock.isHeld) {
                lock.release()
            }
        } catch (_: Throwable) {}
    }

    private fun stopProximityOnMain() {
        proximityPendingRunnable?.let { mainHandler.removeCallbacks(it) }
        proximityPendingRunnable = null
        proximityGate.disable()
        val listener = proximityListener
        proximityListener = null
        if (listener != null) {
            try {
                proximitySensorManager?.unregisterListener(listener)
            } catch (_: Throwable) {}
        }
        proximitySensorManager = null
        proximityActive = false
        releaseProximityWakeLock()
        proximityPowerManager = null
    }

    private fun ensureFocus(audio: AudioManager): Boolean {
        if (hasFocus) {
            return true
        }
        abandonFocus(audio)
        return try {
            val attributes =
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            val listener = AudioManager.OnAudioFocusChangeListener { change -> onFocusChange(change) }
            val request =
                AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                    .setAudioAttributes(attributes)
                    .setAcceptsDelayedFocusGain(false)
                    // Must stay false: when true, AOSP delivers duck requests
                    // (WebView's own GAIN_TRANSIENT_MAY_DUCK focus request)
                    // as AUDIOFOCUS_LOSS_TRANSIENT instead of CAN_DUCK, which
                    // would tear down the earpiece route on every playback.
                    .setWillPauseWhenDucked(false)
                    .setOnAudioFocusChangeListener(listener, mainHandler)
                    .build()
            val result = audio.requestAudioFocus(request)
            if (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                focusRequest = request
                hasFocus = true
                // A fresh grant supersedes any stale interruption flag without
                // emitting `ended`, so a later loss can begin a new interruption
                // even if the UI never called releaseAudio in between.
                interruptionActive = false
                true
            } else {
                false
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun abandonFocus(audio: AudioManager?) {
        val request = focusRequest ?: return
        focusRequest = null
        hasFocus = false
        try {
            audio?.abandonAudioFocusRequest(request)
        } catch (_: Throwable) {}
    }

    @Suppress("DEPRECATION")
    private fun applyLocalRoute(audio: AudioManager, route: String): Boolean =
        try {
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            if (!communicationModeConfirmed(audio.mode)) {
                false
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val targetType =
                    if (route == "earpiece") {
                        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
                    } else {
                        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
                    }
                val device = audio.availableCommunicationDevices.firstOrNull { it.type == targetType }
                if (device == null) {
                    false
                } else {
                    audio.setCommunicationDevice(device)
                }
            } else {
                audio.isSpeakerphoneOn = route == "speaker"
                audio.isSpeakerphoneOn == (route == "speaker")
            }
        } catch (_: Throwable) {
            false
        }

    @Suppress("DEPRECATION")
    private fun stopForcedRoute(audio: AudioManager) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audio.clearCommunicationDevice()
            } else {
                audio.isSpeakerphoneOn = false
            }
        } catch (_: Throwable) {}
        try {
            audio.mode = AudioManager.MODE_NORMAL
        } catch (_: Throwable) {}
    }

    private fun registerDeviceCallback(audio: AudioManager) {
        if (deviceCallback != null) {
            return
        }
        val callback =
            object : AudioDeviceCallback() {
                override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
                    onExternalDevicesChanged()
                }

                override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
                    onExternalDevicesChanged()
                }
            }
        try {
            audio.registerAudioDeviceCallback(callback, mainHandler)
        } catch (_: Throwable) {
            return
        }
        deviceCallback = callback
    }

    private fun unregisterDeviceCallback(audio: AudioManager?) {
        val callback = deviceCallback ?: return
        deviceCallback = null
        try {
            audio?.unregisterAudioDeviceCallback(callback)
        } catch (_: Throwable) {}
    }

    private fun onExternalDevicesChanged() {
        val audio = audioManager ?: return
        val types =
            try {
                audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
            } catch (_: Throwable) {
                return
            }
        val external = classifyExternalRoute(types)
        if (external != activeExternal) {
            activeExternal = external
            applyExternalChange(audio, types, external)
        }
        if (sessionActive) {
            reevaluateAudibility(audio)
        }
    }

    private fun applyExternalChange(audio: AudioManager, types: List<Int>, external: String) {
        emit("external", external)
        if (external != "none") {
            proximityRequested = false
            stopProximityOnMain()
            if (sessionActive) {
                stopForcedRoute(audio)
                activeRoute = "external"
            }
            emit("routeApplied", "external|$external")
            return
        }
        val hasEarpiece = hasBuiltInEarpiece(types)
        val plan =
            planExternalDisconnect(
                hasEarpiece = hasEarpiece,
                sessionActive = sessionActive,
                localApplied =
                    sessionActive && applyLocalRoute(audio, if (hasEarpiece) "earpiece" else "speaker"),
            )
        if (sessionActive) {
            activeRoute = if (plan.emitRouteApplied) plan.fallbackRoute else null
        }
        if (plan.emitRouteApplied) {
            emit("routeApplied", "${plan.fallbackRoute}|none")
        }
        if (plan.emitRouteFailed) {
            emit("routeFailed", "${plan.fallbackRoute}|$VOICE_ROUTE_FAILED_ROUTE")
        }
    }

    private fun onFocusChange(change: Int) {
        val kind = classifyFocusChange(change)
        when (kind) {
            VoiceFocusChangeKind.LOSS_PERMANENT,
            VoiceFocusChangeKind.LOSS_TRANSIENT,
            -> {
                // Permanent loss means the other app owns audio for good:
                // drop the focus request itself. Transient losses keep the
                // request so the system can deliver AUDIOFOCUS_GAIN (ended).
                if (focusChangeAbandonsFocus(change)) {
                    audioManager?.let { abandonFocus(it) }
                }
                if (focusChangeTearsDownSession(change, interruptionActive, sessionActive, activeRoute)) {
                    interruptionActive = true
                    hasFocus = false
                    sessionActive = false
                    activeRoute = null
                    proximityRequested = false
                    stopProximityOnMain()
                    stopAudibilityMonitor()
                    audioManager?.let { stopForcedRoute(it) }
                    emit("interruption", "began")
                }
            }
            VoiceFocusChangeKind.GAIN -> {
                // GAIN only closes a transient interruption flag; it never
                // re-applies a route or resumes playback on its own.
                if (interruptionActive) {
                    interruptionActive = false
                    hasFocus = true
                    emit("interruption", "ended")
                }
            }
            VoiceFocusChangeKind.IGNORE -> {}
        }
    }

    private fun releaseOnMain(emitSuspended: Boolean) {
        val wasActive = sessionActive
        val audio = audioManager
        abandonFocus(audio)
        interruptionActive = false
        audio?.let { stopForcedRoute(it) }
        activeRoute = null
        sessionActive = false
        proximityRequested = false
        stopProximityOnMain()
        stopAudibilityMonitor()
        if (shouldEmitSuspended(wasActive, emitSuspended)) {
            emit("suspended", "")
        }
    }

    private fun readAudible(audio: AudioManager): Boolean =
        try {
            val volume = audio.getStreamVolume(AudioManager.STREAM_MUSIC)
            val muted = audio.isStreamMute(AudioManager.STREAM_MUSIC)
            audibilityFrom(volume, muted)
        } catch (_: Throwable) {
            true
        }

    private fun isMainThread(): Boolean = Looper.myLooper() == Looper.getMainLooper()

    private fun emit(kind: String, value: String) {
        try {
            nativeVoiceEvent(kind, value)
        } catch (_: Throwable) {}
    }

    external fun nativeVoiceEvent(kind: String, value: String)
}
