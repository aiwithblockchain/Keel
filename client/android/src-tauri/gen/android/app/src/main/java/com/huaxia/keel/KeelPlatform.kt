package com.huaxia.keel

import android.Manifest
import android.app.Activity
import android.app.Application
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import androidx.fragment.app.FragmentActivity
import java.lang.ref.WeakReference
import java.security.KeyStore
import java.security.MessageDigest
import java.security.UnrecoverableKeyException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Android side of the shared platform traits.
 *
 * The MWK briefly crosses this object's memory while an AndroidKeyStore
 * AES-GCM key (user-authentication required) wraps or unwraps it. It never
 * reaches JavaScript, and transient copies are best-effort zeroized.
 */
object KeelPlatform {
    private const val KEY_ALIAS = "keel.mwk.v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val BLOB_VERSION: Byte = 1
    private const val IV_BYTES = 12
    private const val MWK_BYTES = 32
    private const val TAG_BYTES = 16
    private const val TAG_BITS = 128

    /** Refresh token: separate key alias, readable without user authentication. */
    private const val REFRESH_ALIAS = "keel.refresh.v1"
    private const val REFRESH_PREFS = "keel.messaging"
    private const val REFRESH_ENTRY = "refresh_token"

    private const val RESULT_OK = 0
    private const val RESULT_USER_CANCEL = 1
    private const val RESULT_LOCKOUT = 2
    private const val RESULT_KEY_INVALIDATED = 3
    private const val RESULT_NO_HARDWARE = 4
    private const val RESULT_NOT_ENROLLED = 5
    private const val RESULT_NOT_CONFIGURED = 6
    private const val RESULT_UNSUPPORTED = 7
    private const val RESULT_CRYPTO = 8
    private const val RESULT_INTERNAL = 9
    private const val RESULT_LOCKOUT_PERMANENT = 10

    @Volatile
    private var activityRef: WeakReference<Activity>? = null
    /** Keeps FLAG_SECURE across an Activity recreate (font/display size). */
    private val secureFlagState = SecureFlagState()
    private const val SECURE_APPLY_TIMEOUT_MS = 2_000L
    @Volatile
    private var activePrompt: BiometricPrompt? = null
    @Volatile
    private var activeCallbackId: Long = 0

    /**
     * The permission prompt goes through our own launcher, registered in
     * `attach` (onCreate), instead of WryActivity's shared result slot: the
     * result then carries which permission answered it, so a late or foreign
     * answer cannot resolve the wrong caller.
     */
    private var permissionLauncher: ActivityResultLauncher<Array<String>>? = null

    /**
     * Process-wide prompt bookkeeping: the active waiter plus any timed-out
     * permission names whose system dialog may still deliver a late answer.
     * Activity recreation keeps this state; the recreated launcher routes its
     * callback here.
     */
    private val permissionPromptTracker = PermissionPromptTracker()

    /**
     * CSS variables the shell publishes for the shared UI's viewport math.
     * `env(safe-area-inset-bottom)` stays 0 for system bars in Android
     * WebView, so the page cannot see the navigation/gesture area on its own.
     *
     * - `--keel-nav-safe-bottom`: first-frame fallback only (the published
     *   inset). The shared UI overwrites it once it has measured the visual
     *   viewport.
     * - `--keel-nav-inset`: the navigation/gesture inset the shell has not
     *   consumed itself (0 in three-button navigation), in px.
     * - `--keel-view-height`: WebView view height, in px.
     */
    private const val SAFE_BOTTOM_VAR = "--keel-nav-safe-bottom"
    private const val NAV_INSET_VAR = "--keel-nav-inset"
    private const val VIEW_HEIGHT_VAR = "--keel-view-height"
    /**
     * Android's `env(safe-area-inset-bottom)` is always 0 for system bars, and
     * the shared stylesheet falls back to `env()` when the variable is absent;
     * that fallback would resolve to the platform default. Pinning the
     * variable to 0 makes the CSS default explicit and independent of the
     * navigation mode.
     */
    private const val ENV_BOTTOM_VAR = "--keel-env-bottom"
    /** Latest published nav inset (px); 0 when the shell pads the bar away. */
    @Volatile
    private var navInsetPx = 0
    /** Three-button decision from the last insets dispatch (equal ⇒ three). */
    @Volatile
    private var threeButtonNav = true
    /** Latest IME bottom inset (px). */
    @Volatile
    private var imeInsetPx = 0
    /** Last published raw values in CSS px (= dp); -1 until the first push. */
    @Volatile
    private var navInsetCssPx = -1
    @Volatile
    private var viewHeightCssPx = -1
    /** The live WebView; only used to push the CSS variables. */
    @Volatile
    private var webViewRef: WeakReference<WebView>? = null
    /** Handle of the document-start script, replaced when the values change. */
    private var documentStartScript: ScriptHandler? = null
    /** Separate handler for the constant `--keel-env-bottom` document-start. */
    private var envBottomScript: ScriptHandler? = null
    /** Watches Secure "navigation_mode"; only redispatches, never reads. */
    private var navigationModeObserver: ContentObserver? = null
    /** Foreground re-dispatch: the cheap double insurance after a return. */
    private var lifecycleCallbacks: Application.ActivityLifecycleCallbacks? = null
    /**
     * True between the live Activity's onResume and onPause. The window-focus
     * flag can still read true while the system already hides the clipboard
     * during a background transition; this flag closes that gap.
     */
    @Volatile
    private var activityForeground = false

    /**
     * Serializes foreground transitions, core-driven lock resets and the
     * delivered-notification clear. The generation closes the gap between
     * checking foreground and calling cancelAll: a lifecycle/lock reset
     * either advances it before the clear's execute-check or waits until the
     * in-flight cancelAll returns.
     */
    private val notificationClearGate = Any()
    private var notificationClearGeneration = 0L

    private fun updateActivityForeground(foreground: Boolean) {
        synchronized(notificationClearGate) {
            activityForeground = foreground
            notificationClearGeneration += 1
        }
    }

    /** Longest a recreate/restore may swallow back before the user is let out. */
    private const val BACK_GUARD_TIMEOUT_MS = 5_000L
    /**
     * Grace after the page reports loaded. The WebView can finish a cached
     * page in tens of milliseconds, before React has mounted its own back
     * handler, so releasing at that instant would leave a gap.
     */
    private const val BACK_GUARD_RELEASE_DELAY_MS = 1_500L
    private val mainHandler = Handler(Looper.getMainLooper())

    /**
     * Set while an Activity is being recreated or restored from a saved state.
     * During that window the WebView is not running yet, so a back press is
     * swallowed instead of closing the app.
     */
    @Volatile
    private var backGuardActive = false

    private val releaseBackGuardTask = Runnable { disarmBackGuard() }
    private val backGuardTimeoutTask = Runnable { disarmBackGuard() }

    /**
     * MainActivity hands over its always-enabled dispatcher callback.
     *
     * The callback must run for the whole Activity lifetime; the boot guard
     * only decides whether a press is swallowed, never whether the callback
     * is enabled, so this only makes sure it starts enabled.
     */
    @JvmStatic
    fun bindBackCallback(callback: OnBackPressedCallback) {
        callback.isEnabled = true
    }

    /** Starts the boot back guard; a page load or the timeout releases it. */
    @JvmStatic
    fun armBackGuard() {
        backGuardActive = true
        mainHandler.removeCallbacks(releaseBackGuardTask)
        mainHandler.removeCallbacks(backGuardTimeoutTask)
        mainHandler.postDelayed(backGuardTimeoutTask, BACK_GUARD_TIMEOUT_MS)
    }

    /** Called from Rust once the page has loaded, or by the timeout. */
    @JvmStatic
    fun releaseBackGuard() {
        mainHandler.removeCallbacks(releaseBackGuardTask)
        mainHandler.postDelayed(releaseBackGuardTask, BACK_GUARD_RELEASE_DELAY_MS)
        // Anchor the hard timeout at the release request as well: a page that
        // finishes late must still get the full grace period.
        mainHandler.removeCallbacks(backGuardTimeoutTask)
        mainHandler.postDelayed(backGuardTimeoutTask, BACK_GUARD_TIMEOUT_MS)
    }

    /** Drops any leftover guard state; used by a fresh (cold) launch. */
    @JvmStatic
    fun resetBackGuard() {
        mainHandler.removeCallbacks(releaseBackGuardTask)
        mainHandler.removeCallbacks(backGuardTimeoutTask)
        disarmBackGuard()
    }

    /** True when the system back press must be swallowed during boot. */
    @JvmStatic
    fun consumeBackWhileBooting(): Boolean = backGuardActive

    private fun disarmBackGuard() {
        backGuardActive = false
    }

    /** The live Activity; media pickers and recorders need it for results. */
    @JvmStatic
    fun activity(): Activity? = activityRef?.get()

    /** True between the live Activity's onResume and onPause. */
    @JvmStatic
    fun isForeground(): Boolean = activityForeground

    /**
     * Cold-start catch-up called by Rust after it registers its lifecycle
     * state. Posting to the main thread keeps this ordered with the live
     * Activity's resume/pause callbacks; it announces foreground only while
     * the Activity is still resumed and never relaxes fail-closed background.
     */
    @JvmStatic
    fun replayInitialLifecycle() {
        mainHandler.post {
            if (activityForeground) {
                notifyNativeLifecycle("resume")
            }
        }
    }

    /**
     * Pre-draw replay called at the start of Activity.onCreate (before the
     * WebView is created) so a recreated Activity never paints an export
     * secret before FLAG_SECURE lands on its new window.
     */
    @JvmStatic
    fun restoreSecure(activity: Activity) {
        if (!secureFlagState.isRequested) return
        if (!applySecure(activity, true)) {
            Log.e("Keel", "FLAG_SECURE pre-draw replay failed")
        }
    }

    @JvmStatic
    fun attach(activity: Activity) {
        activityRef = WeakReference(activity)
        if (secureFlagState.isRequested) {
            if (!applySecure(activity, true)) {
                Log.e("Keel", "FLAG_SECURE attach replay failed")
            }
        } else {
            applySecure(activity, false)
        }
        // A recreated Activity dispatches its own insets; values from the old
        // window must not shape the new frame. The CSS variable keeps its
        // value until the next dispatch (the doc-start script covers reloads).
        navInsetPx = 0
        imeInsetPx = 0
        // Edge-to-edge does not resize the window for the keyboard, so the
        // WebView would keep its full-height viewport and Chrome would pan the
        // visual viewport, pushing the screen header off-screen. Shrink the
        // content area by the IME inset instead.
        val content = activity.findViewById<View>(android.R.id.content)
        if (content != null) {
            ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
                // The listener stays on an old content view after a recreate;
                // its dispatches must not drive the new WebView with stale
                // geometry.
                if (activityRef?.get() !== activity) {
                    return@setOnApplyWindowInsetsListener insets
                }
                val imeBottom =
                    insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
                val navBottom =
                    insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
                val gestureBottom =
                    insets
                        .getInsets(WindowInsetsCompat.Type.mandatorySystemGestures())
                        .bottom
                // Equal values mean three-button navigation: only gesture
                // navigation reserves a strip larger than the bar.
                val threeButton = gestureBottom <= navBottom
                imeInsetPx = imeBottom
                // Three-button: the shell pads the bar away itself, so it owns
                // that area and must publish 0 (see the safe-area semantics
                // doc). Gesture: the WebView keeps drawing under the strip, so
                // the raw value goes to the shared UI.
                val paddingBottom = if (threeButton) maxOf(imeBottom, navBottom) else imeBottom
                val paddingChanged = view.paddingBottom != paddingBottom
                if (paddingChanged) {
                    view.updatePadding(bottom = paddingBottom)
                }
                navInsetPx = if (threeButton) 0 else maxOf(navBottom, gestureBottom)
                if (threeButton != threeButtonNav) {
                    threeButtonNav = threeButton
                    // The published values changed meaning; the next publish
                    // must not be swallowed by the dedupe cache, and the
                    // document-start script has to be registered again.
                    navInsetCssPx = -1
                    viewHeightCssPx = -1
                }
                // Never publish with a stale height: after a padding change the
                // layout listener publishes the new inset and the padded height
                // together, so no frame pairs a padded WebView with the old
                // inset. Without a padding change the geometry is final.
                if (!paddingChanged) {
                    publishViewport()
                }
                insets
            }
            ViewCompat.requestApplyInsets(content)
        }
        startNavigationModeObserver(activity)
        startLifecycleCallbacks(activity)
        // The launcher can only attach to a ComponentActivity. The `as?` is a
        // narrowing, not a defensive branch: MainActivity → TauriActivity →
        // WryActivity → AppCompatActivity → ComponentActivity. Registration
        // must happen before the Activity is started — exactly this attach
        // (onCreate) call.
        val host = activity as? ComponentActivity
        permissionLauncher = if (host == null) {
            Log.e(
                "Keel",
                "permission launcher host is not a ComponentActivity; " +
                    "permission requests will answer unknown/BUSY",
            )
            null
        } else {
            try {
                host.registerForActivityResult(
                    ActivityResultContracts.RequestMultiplePermissions(),
                ) { grants -> dispatchPermissionResult(grants) }
            } catch (failure: Throwable) {
                Log.e("Keel", "permission launcher registration failed", failure)
                null
            }
        }
    }

    /**
     * Watches the secure navigation-mode setting. The value is never read
     * here: a redispatch re-runs the one insets path that decides the mode,
     * so a stale variable cannot survive a switch between overlay and
     * three-button navigation.
     */
    private fun startNavigationModeObserver(activity: Activity) {
        if (navigationModeObserver != null) {
            return
        }
        val observer =
            object : ContentObserver(Handler(Looper.getMainLooper())) {
                override fun onChange(selfChange: Boolean) {
                    val current = activityRef?.get() ?: return
                    val content = current.findViewById<View>(android.R.id.content) ?: return
                    ViewCompat.requestApplyInsets(content)
                }
            }
        activity.contentResolver.registerContentObserver(
            Settings.Secure.getUriFor("navigation_mode"),
            false,
            observer,
        )
        navigationModeObserver = observer
    }

    /**
     * Cheap double insurance for a return to the foreground: dispatch the
     * insets again and publish once, in case a mode change arrived while the
     * app was in the background.
     */
    private fun startLifecycleCallbacks(activity: Activity) {
        if (lifecycleCallbacks != null) {
            return
        }
        val callbacks =
            object : Application.ActivityLifecycleCallbacks {
                override fun onActivityResumed(resumed: Activity) {
                    if (activityRef?.get() !== resumed) {
                        return
                    }
                    updateActivityForeground(true)
                    // Authoritative AppState resume: native samples the clock
                    // and completes the lock decision before any active signal.
                    notifyNativeLifecycle("resume")
                    KeelVoiceRoute.onAppForegrounded()
                    // A conditional clipboard clear remembered while backgrounded
                    // retries as soon as the app resumes; the window-focus
                    // callback covers a focus that only returns later still.
                    pendingClipboardClear?.let { pending ->
                        attemptClipboardClear(resumed, pending, dropWhenUnreadable = false)
                    }
                    val content = resumed.findViewById<View>(android.R.id.content) ?: return
                    // Only redispatch: the insets path updates the inset and
                    // the padding, and the layout listener publishes both
                    // values after the re-measure.
                    ViewCompat.requestApplyInsets(content)
                }

                override fun onActivityCreated(activity: Activity, state: Bundle?) {}

                override fun onActivityStarted(activity: Activity) {}

                override fun onActivityPaused(activity: Activity) {
                    if (activityRef?.get() !== activity) {
                        return
                    }
                    updateActivityForeground(false)
                    // Background is announced immediately, before any other
                    // pause work; the native side records the timestamp.
                    notifyNativeLifecycle("background")
                    KeelVoiceRoute.onAppBackgrounded()
                }

                override fun onActivityStopped(activity: Activity) {
                    if (activityRef?.get() !== activity) {
                        return
                    }
                    // Backstop for a missed pause: releaseOnMain emits
                    // suspended only once per active session, so a normal
                    // pause→stop pair stays single-shot.
                    updateActivityForeground(false)
                    notifyNativeLifecycle("background")
                    KeelVoiceRoute.onAppBackgrounded()
                }

                override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

                override fun onActivityDestroyed(activity: Activity) {}
            }
        activity.application.registerActivityLifecycleCallbacks(callbacks)
        lifecycleCallbacks = callbacks
    }

    /** MainActivity hands over the WebView Wry just created. */
    @JvmStatic
    fun bindWebView(webView: WebView) {
        webViewRef = WeakReference(webView)
        // A recreated Activity brings a new WebView; the old handler died
        // with it.
        documentStartScript = null
        // The constant env fallback never depends on layout, so it is
        // registered unconditionally — the zero-size guard in
        // publishViewport must not keep it out of the first frame.
        envBottomScript = null
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            try {
                envBottomScript =
                    WebViewCompat.addDocumentStartJavaScript(
                        webView,
                        envBottomScriptSource(),
                        setOf("*"),
                    )
            } catch (_: Throwable) {
                // The runtime push below still covers this load.
            }
        }
        webView.evaluateJavascript(envBottomScriptSource(), null)
        // The new WebView has received none of the published values yet; clear
        // the dedupe cache so the first publish always runs, even when the
        // geometry matches the old window.
        navInsetCssPx = -1
        viewHeightCssPx = -1
        // The first insets dispatch can arrive before the WebView has a size;
        // publish again once layout settles so the first frame never keeps a
        // stale value.
        webView.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            publishViewport()
        }
        // A listener added after the first layout never fires for it; publish
        // once the view is attached and sized.
        webView.post { publishViewport() }
        publishViewport()
    }

    /**
     * Publishes the two values the shared UI uses to work out the navigation
     * coverage from the visual viewport, in CSS px (= dp):
     * `--keel-nav-inset` (the inset the shell has not consumed; 0 in
     * three-button navigation) and `--keel-view-height` (WebView view height
     * after the shell padding). Live updates never touch
     * `--keel-nav-safe-bottom`; only the document-start script writes that
     * first-frame fallback.
     */
    private fun publishViewport() {
        val view = webViewRef?.get() ?: return
        // Before the first layout there is no height to pair with the inset;
        // the layout listener publishes once the size is known.
        if (view.width == 0 || view.height == 0) {
            return
        }
        val density = view.resources.displayMetrics.density
        val insetCssPx = Math.round(navInsetPx / density)
        val heightCssPx = Math.round(view.height / density)
        if (insetCssPx == navInsetCssPx && heightCssPx == viewHeightCssPx) {
            return
        }
        navInsetCssPx = insetCssPx
        viewHeightCssPx = heightCssPx
        val documentStart =
            viewportScriptSource(
                documentStart = true,
                navInsetCssPx = insetCssPx,
                viewHeightCssPx = heightCssPx,
            )
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            try {
                documentStartScript?.remove()
                documentStartScript =
                    WebViewCompat.addDocumentStartJavaScript(view, documentStart, setOf("*"))
            } catch (_: Throwable) {
                // The current-document push below still covers this load; the
                // page guard already rejects WebViews older than Chrome 108.
            }
        }
        view.evaluateJavascript(
            viewportScriptSource(
                documentStart = false,
                navInsetCssPx = insetCssPx,
                viewHeightCssPx = heightCssPx,
            ),
            null,
        )
    }

    /**
     * The document-start copy also sets `--keel-nav-safe-bottom` to the value
     * being published (0 in three-button navigation, the gesture strip
     * otherwise) so the first frame cannot sit on it; live updates leave that
     * variable to the shared UI.
     */
    private fun viewportScriptSource(
        documentStart: Boolean,
        navInsetCssPx: Int,
        viewHeightCssPx: Int,
    ): String {
        val fallback =
            if (documentStart) {
                "document.documentElement.style.setProperty('" + SAFE_BOTTOM_VAR + "',nav);"
            } else {
                ""
            }
        return "(function(){" +
            "var nav='" + navInsetCssPx + "px';" +
            "var height='" + viewHeightCssPx + "px';" +
            "function apply(){if(document.documentElement){" +
            fallback +
            "document.documentElement.style.setProperty('" + NAV_INSET_VAR + "',nav);" +
            "document.documentElement.style.setProperty('" + VIEW_HEIGHT_VAR + "',height);}};" +
            "apply();" +
            "if(document.readyState==='loading'){" +
            "document.addEventListener('DOMContentLoaded',apply,{once:true});}" +
            "})();"
    }

    /**
     * Constant document-start for `--keel-env-bottom`: written before any page
     * script runs, and re-applied on DOMContentLoaded when it lands early.
     */
    private fun envBottomScriptSource(): String =
        "(function(){" +
            "function apply(){if(document.documentElement){" +
            "document.documentElement.style.setProperty('" + ENV_BOTTOM_VAR + "','0px');}};" +
            "apply();" +
            "if(document.readyState==='loading'){" +
            "document.addEventListener('DOMContentLoaded',apply,{once:true});}" +
            "})();"

    @JvmStatic
    fun detach(activity: Activity) {
        activity.runOnUiThread {
            if (activityRef?.get() === activity) {
                activityRef = null
                updateActivityForeground(false)
                notifyNativeLifecycle("background")
                webViewRef = null
                documentStartScript = null
                envBottomScript = null
                navigationModeObserver?.let { observer ->
                    activity.contentResolver.unregisterContentObserver(observer)
                }
                navigationModeObserver = null
                lifecycleCallbacks?.let { callbacks ->
                    activity.application.unregisterActivityLifecycleCallbacks(callbacks)
                }
                lifecycleCallbacks = null
                activePrompt?.cancelAuthentication()
                activePrompt = null
                activeCallbackId = 0
                KeelVoiceRoute.onAppDetached()
            }
        }
    }

    /** 0 unsupported, 1 not enrolled, 2 strong available, 3 weak only. */
    @JvmStatic
    fun biometricStatus(context: Context): Int {
        return try {
            val manager = BiometricManager.from(context)
            if (manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) ==
                BiometricManager.BIOMETRIC_SUCCESS
            ) {
                2
            } else {
                when (manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK)) {
                    BiometricManager.BIOMETRIC_SUCCESS -> 3
                    BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> 1
                    else -> 0
                }
            }
        } catch (_: Throwable) {
            0
        }
    }

    /**
     * Applies FLAG_SECURE to the live window and returns true only after the
     * window's attributes confirm the requested bit state. No live Activity,
     * a finishing/destroyed Activity, a timeout or a window error returns
     * false; `secureRequested` changes only on a confirmed success so a
     * failed begin can be rolled back by the Rust core.
     */
    @JvmStatic
    fun setSecure(secure: Boolean): Boolean {
        val activity = activityRef?.get() ?: return false
        if (activity.isFinishing || activity.isDestroyed) return false
        return secureFlagState.commit(secure) { requested ->
            applyOnLiveActivity(activity, requested)
        }
    }

    private fun applyOnLiveActivity(activity: Activity, secure: Boolean): Boolean {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return applySecureIfCurrent(activity, secure)
        }
        val latch = CountDownLatch(1)
        val applied = AtomicBoolean(false)
        val posted = mainHandler.post {
            try {
                applied.set(applySecureIfCurrent(activity, secure))
            } finally {
                latch.countDown()
            }
        }
        if (!posted) return false
        if (!latch.await(SECURE_APPLY_TIMEOUT_MS, TimeUnit.MILLISECONDS)) return false
        return applied.get()
    }

    private fun applySecureIfCurrent(activity: Activity, secure: Boolean): Boolean {
        if (activityRef?.get() !== activity) return false
        if (activity.isFinishing || activity.isDestroyed) return false
        return applySecure(activity, secure)
    }

    private fun applySecure(activity: Activity, secure: Boolean): Boolean {
        return try {
            val flag = WindowManager.LayoutParams.FLAG_SECURE
            if (secure) {
                activity.window.addFlags(flag)
            } else {
                activity.window.clearFlags(flag)
            }
            val actual = (activity.window.attributes.flags and flag) != 0
            actual == secure
        } catch (_: Throwable) {
            false
        }
    }

    @JvmStatic
    internal fun resetSecureForTest() {
        secureFlagState.resetForTest()
    }

    @JvmStatic
    fun wrap(mwk: ByteArray, replaceExisting: Boolean, callbackId: Long) {
        val copy = mwk.copyOf()
        mwk.fill(0)
        start(callbackId, copy, encrypt = true, replaceExisting = replaceExisting)
    }

    @JvmStatic
    fun unwrap(blob: ByteArray, callbackId: Long) {
        val copy = blob.copyOf()
        blob.fill(0)
        start(callbackId, copy, encrypt = false, replaceExisting = false)
    }

    @JvmStatic
    fun cancel(callbackId: Long) {
        val activity = activityRef?.get() ?: return
        activity.runOnUiThread {
            if (callbackId != activeCallbackId) {
                return@runOnUiThread
            }
            val prompt = activePrompt ?: return@runOnUiThread
            activePrompt = null
            activeCallbackId = 0
            prompt.cancelAuthentication()
        }
    }

    /** Monotonic clock that keeps counting during deep sleep (CLOCK_BOOTTIME). */
    @JvmStatic
    fun elapsedRealtimeMs(): Long = SystemClock.elapsedRealtime()

    /**
     * Deletes the AndroidKeyStore entry that wraps the MWK. The entry is not
     * probed first: a biometric-protected key can throw
     * UserNotAuthenticatedException from `getEntry`, which would misreport a
     * successful cleanup as failure. `deleteEntry` on an absent alias is a
     * no-op, so absence still counts as success while a genuine failure (I/O,
     * corrupted keystore) returns false so callers can fail closed instead of
     * trusting a credential that still exists.
     */
    @JvmStatic
    fun deleteKey(): Boolean = deleteKeyEntry()

    private fun deleteKeyEntry(): Boolean {
        return try {
            val store = KeyStore.getInstance("AndroidKeyStore")
            store.load(null)
            store.deleteEntry(KEY_ALIAS)
            true
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Refresh-token storage. The AES-256-GCM key is generated in and never
     * leaves AndroidKeyStore; SharedPreferences holds only IV||ciphertext.
     * No user authentication is required so a background refresh can read it,
     * and the kernel clears the entry only on a wipe. Any keystore or
     * preference failure reports "2"/false so callers fail closed.
     *
     * Load encoding parsed by the Rust bridge:
     *   "0" no token; "1:<token>" token present; "2" storage failure.
     */
    @JvmStatic
    fun refreshTokenLoad(context: Context): String {
        val stored = try {
            prefs(context).getString(REFRESH_ENTRY, null)
        } catch (_: Throwable) {
            return "2"
        } ?: return "0"
        return try {
            val payload = Base64.decode(stored, Base64.NO_WRAP)
            if (payload.size <= IV_BYTES) {
                return "2"
            }
            val iv = payload.copyOfRange(0, IV_BYTES)
            val ciphertext = payload.copyOfRange(IV_BYTES, payload.size)
            val key = getExistingRefreshKey() ?: return "2"
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
            "1:" + String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        } catch (_: Throwable) {
            "2"
        }
    }

    @JvmStatic
    fun refreshTokenStore(context: Context, token: String): Boolean {
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateRefreshKey())
            val ciphertext = cipher.doFinal(token.toByteArray(Charsets.UTF_8))
            val payload = cipher.iv + ciphertext
            prefs(context)
                .edit()
                .putString(REFRESH_ENTRY, Base64.encodeToString(payload, Base64.NO_WRAP))
                .commit()
        } catch (_: Throwable) {
            false
        }
    }

    @JvmStatic
    fun refreshTokenClear(context: Context): Boolean {
        return try {
            prefs(context).edit().remove(REFRESH_ENTRY).commit()
        } catch (_: Throwable) {
            false
        }
    }

    private fun prefs(context: Context): SharedPreferences =
        context.getSharedPreferences(REFRESH_PREFS, Context.MODE_PRIVATE)

    private fun getExistingRefreshKey(): SecretKey? {
        val store = KeyStore.getInstance("AndroidKeyStore")
        store.load(null)
        return (store.getEntry(REFRESH_ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey
    }

    private fun getOrCreateRefreshKey(): SecretKey {
        getExistingRefreshKey()?.let { return it }
        val generator =
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        val builder = KeyGenParameterSpec.Builder(
            REFRESH_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(false)
        generator.init(builder.build())
        return generator.generateKey()
    }

    /**
     * Best-effort clipboard wipe. Clearing may be refused (no focus, another
     * app owns the clip); the UI treats this as advisory, so failures stay
     * inside this method.
     */
    @JvmStatic
    fun clearClipboard(context: Context) {
        try {
            val manager =
                context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                manager.clearPrimaryClip()
            } else {
                manager.setPrimaryClip(ClipData.newPlainText("", ""))
            }
        } catch (_: Throwable) {
            // Nothing to clear, or the clipboard is unavailable.
        }
    }

    /**
     * Reads plain text from the system clipboard for the import screen's Paste
     * button. Android only lets the focused app read the clip, and OEMs may
     * refuse; every failure returns null and the UI shows its own hint.
     */
    @JvmStatic
    fun readClipboardText(context: Context): String? {
        return try {
            val manager =
                context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    ?: return null
            val clip = manager.primaryClip ?: return null
            if (clip.itemCount == 0) return null
            clip.getItemAt(0).coerceToText(context)?.toString()
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Hash of the secret the export page asked to clear while the window had
     * no input focus. Android 10+ returns a null primary clip to an unfocused
     * app, so the clear issued on backgrounding cannot run then; regaining
     * focus retries this one hash. Only a clipboard still holding exactly that
     * text is cleared — anything copied since hashes differently.
     */
    @Volatile
    private var pendingClipboardClear: String? = null

    /**
     * Clears the clipboard only when its text still hashes to `expectedHash`
     * (lowercase SHA-256 hex). The read, compare and clear happen inside this
     * one call on the caller's thread — best effort only, since the system
     * clipboard has no CAS and another process can still write between the
     * two ClipboardManager calls. Empty or missing text, a mismatching hash
     * and any failure all leave the clipboard untouched and answer false.
     * While the app is not resumed/focused the system hides the clip
     * (Android 10+), so the hash is remembered and retried on resume and on
     * window focus. The focus flag can still read true during the background
     * transition while the clip is already hidden, so a null/empty read is
     * remembered too; a retry that still reads nothing drops it instead of
     * re-pending forever.
     */
    @JvmStatic
    fun clearClipboardIfHash(context: Context, expectedHash: String): Boolean {
        if (expectedHash.isEmpty()) return false
        return attemptClipboardClear(context, expectedHash, dropWhenUnreadable = false)
    }

    /**
     * Retries the conditional clear remembered while backgrounded or while a
     * transitional read came back hidden. Called on the main thread from
     * MainActivity.onWindowFocusChanged; a mismatching or still-empty
     * clipboard drops the pending hash, never clears.
     */
    @JvmStatic
    fun onWindowFocusChanged(hasFocus: Boolean) {
        if (!hasFocus) return
        val pending = pendingClipboardClear ?: return
        val activity = activityRef?.get() ?: return
        attemptClipboardClear(activity, pending, dropWhenUnreadable = true)
    }

    private fun attemptClipboardClear(
        context: Context,
        expectedHash: String,
        dropWhenUnreadable: Boolean,
    ): Boolean {
        val foreground = activityForeground
        val focused = activityRef?.get()?.window?.decorView?.hasWindowFocus() == true
        var manager: ClipboardManager? = null
        val clipText: String? = if (foreground && focused) {
            try {
                manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                val clip = manager?.primaryClip
                if (clip != null && clip.itemCount > 0) {
                    clip.getItemAt(0).coerceToText(context)?.toString()
                } else {
                    null
                }
            } catch (_: Throwable) {
                null
            }
        } else {
            null
        }
        val step =
            decideClipboardClear(
                expectedHash = expectedHash,
                pending = pendingClipboardClear,
                foreground = foreground,
                focused = focused,
                dropWhenUnreadable = dropWhenUnreadable,
                clipText = clipText,
                hash = ::clipboardTextHash,
            )
        if (!step.clear) {
            pendingClipboardClear = step.pending
            return false
        }
        val cleared = try {
            val m = manager
            if (m == null) {
                false
            } else {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    m.clearPrimaryClip()
                } else {
                    m.setPrimaryClip(ClipData.newPlainText("", ""))
                }
                true
            }
        } catch (_: Throwable) {
            false
        }
        pendingClipboardClear = if (cleared || dropWhenUnreadable) null else expectedHash
        return cleared
    }

    private const val PERMISSION_PREFS = "keel.permissions"

    private fun permissionRequested(context: Context, key: String): Boolean {
        return try {
            context
                .getSharedPreferences(PERMISSION_PREFS, Context.MODE_PRIVATE)
                .getBoolean(key, false)
        } catch (_: Throwable) {
            false
        }
    }

    private fun markPermissionRequested(context: Context, key: String) {
        try {
            context
                .getSharedPreferences(PERMISSION_PREFS, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(key, true)
                .apply()
        } catch (_: Throwable) {
            // Best effort: a lost flag only makes the state look unasked.
        }
    }

    /** Whether the runtime POST_NOTIFICATIONS dialog was ever shown. */
    private fun notificationRequested(context: Context): Boolean {
        return permissionRequested(context, KEY_NOTIFICATION_REQUESTED)
    }

    private const val KEY_NOTIFICATION_GRANTED_SEEN = "notification_granted_seen"

    /**
     * Whether the POST_NOTIFICATIONS grant was observed at least once. Tells
     * an external revocation (`pm revoke` or the system settings toggle) apart
     * from an in-app dialog denial: a revoked grant reports the never-asked
     * state again so the row can prompt, while a denial stays denied.
     */
    private fun notificationGrantedSeen(context: Context): Boolean {
        return try {
            context
                .getSharedPreferences(PERMISSION_PREFS, Context.MODE_PRIVATE)
                .getBoolean(KEY_NOTIFICATION_GRANTED_SEEN, false)
        } catch (_: Throwable) {
            false
        }
    }

    private fun setNotificationGrantedSeen(context: Context, seen: Boolean) {
        try {
            context
                .getSharedPreferences(PERMISSION_PREFS, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_NOTIFICATION_GRANTED_SEEN, seen)
                .apply()
        } catch (_: Throwable) {
            // Best effort: a lost flag only affects the revoked-grant state.
        }
    }

    /** Whether the runtime CAMERA dialog was ever shown. */
    private fun cameraRequested(context: Context): Boolean {
        return permissionRequested(context, KEY_CAMERA_REQUESTED)
    }

    /** Whether the runtime RECORD_AUDIO dialog was ever shown. */
    private fun microphoneRequested(context: Context): Boolean {
        return permissionRequested(context, KEY_MICROPHONE_REQUESTED)
    }

    /** One system permission dialog at a time; see [PermissionRequestGate]. */
    private val permissionRequestGate = PermissionRequestGate()

    /**
     * Reads notification permission state without prompting. On API 33+ the
     * runtime POST_NOTIFICATIONS grant is authoritative; the app-level system
     * toggle still wins (granted permission with notifications turned off
     * reports denied). A not-granted permission distinguishes never-asked
     * (notDetermined, can request) from a prior denial: a denial stays
     * requestable while the system offers a rationale, otherwise it is
     * permanent (settings-only). A grant that disappeared without an in-app
     * dialog denial (revoked via `pm revoke` or system settings) reports
     * notDetermined again so the system can prompt once more. Encoded as
     * "status|canRequest" (1/0).
     */
    @JvmStatic
    fun notificationPermission(context: Context): String {
        return try {
            val manager =
                context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                    ?: return "unknown|0"
            val enabled = manager.areNotificationsEnabled()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val granted =
                    context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
                        PackageManager.PERMISSION_GRANTED
                if (granted && !notificationGrantedSeen(context)) {
                    setNotificationGrantedSeen(context, true)
                }
                encodeNotificationPermission(
                    granted = granted,
                    enabled = enabled,
                    requested = notificationRequested(context),
                    grantedSeen = notificationGrantedSeen(context),
                    rationale = {
                        activityRef?.get()?.shouldShowRequestPermissionRationale(
                            Manifest.permission.POST_NOTIFICATIONS,
                        ) ?: false
                    },
                )
            } else {
                "${if (enabled) "granted" else "denied"}|0"
            }
        } catch (_: Throwable) {
            "unknown|0"
        }
    }

    /**
     * Clears every notification this app delivered, but only while the live
     * Activity is resumed and the shell generation still matches the value
     * captured before the core's ready edge. The foreground check, generation
     * execute-check and cancelAll run under one serial gate; the manager
     * lookup, foreground guard and cancelAll failure all fail closed to false.
     * No notification content is read or logged, and no permission is requested.
     */
    @JvmStatic
    fun clearDeliveredNotifications(context: Context, expectedGeneration: Long): Boolean {
        return try {
            val manager =
                context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                    ?: return false
            synchronized(notificationClearGate) {
                clearDeliveredNotificationsIfCurrent(
                    activityForeground,
                    notificationClearGeneration,
                    expectedGeneration,
                ) { manager.cancelAll() }
            }
        } catch (_: Throwable) {
            false
        }
    }

    /** Snapshot of the shell notification-clear generation for core execute-check. */
    @JvmStatic
    fun notificationClearGeneration(): Long {
        synchronized(notificationClearGate) {
            return notificationClearGeneration
        }
    }

    /** Core-driven reset for lock/invalidation/erase/logout while foreground. */
    @JvmStatic
    fun resetNotificationClearGeneration() {
        synchronized(notificationClearGate) {
            notificationClearGeneration += 1
        }
    }

    /**
     * Asks for POST_NOTIFICATIONS through the Activity's launcher and blocks
     * this (worker) thread until the system dialog settles. The "asked" marker
     * is written from the permission result callback, so it only records a
     * dialog that actually reached the user; a timeout keeps the prompt as a
     * late-answer candidate and returns the distinct timeout status so Rust can
     * arm its late-enable marker. A prompt that never ran or timed out before
     * answering leaves the markers unset and the next attempt may prompt again.
     * Must never run on the UI thread; the Rust command calls it from a
     * blocking task.
     */
    @JvmStatic
    fun requestNotificationPermission(): String {
        // The gate serializes prompts and the launcher's name check rejects a
        // stray answer; a busy or failed prompt answers "unknown" instead of
        // queueing a second dialog or faking a state. Waiting here is fine
        // only because the caller is a worker thread.
        val activity = activityRef?.get() ?: return "unknown|0"
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return notificationPermission(activity)
        }
        if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            return notificationPermission(activity)
        }
        return permissionRequestRaw(
            promptPermissionOutcome(activity, Manifest.permission.POST_NOTIFICATIONS),
        ) { notificationPermission(activity) }
    }

    /**
     * Reads the CAMERA permission without prompting. Android cannot tell
     * "never asked" from "denied for good", so a persisted marker (as with
     * notifications) separates notDetermined from denied; a denial stays
     * requestable while the system offers a rationale. The rationale probe
     * needs a real Activity; without one the answer reports unknown rather
     * than guessing.
     */
    @JvmStatic
    fun cameraPermission(context: Context): String {
        return try {
            val granted =
                context.checkSelfPermission(Manifest.permission.CAMERA) ==
                    PackageManager.PERMISSION_GRANTED
            val activity = activityRef?.get()
            encodeCameraPermission(
                granted = granted,
                requested = cameraRequested(context),
                rationale =
                    activity?.shouldShowRequestPermissionRationale(
                        Manifest.permission.CAMERA,
                    ) ?: false,
                hasActivity = activity != null,
            )
        } catch (_: Throwable) {
            "unknown|0"
        }
    }

    /**
     * Asks for CAMERA through the Activity's launcher and blocks this (worker)
     * thread until the system dialog settles. The "asked" marker is written
     * from the permission result callback, so it only records a dialog that
     * actually reached the user; a timeout keeps the prompt as a late-answer
     * candidate and returns the distinct timeout status. A prompt that never
     * ran or timed out before answering leaves the markers unset and the next
     * attempt may prompt again. Must never run on the UI thread; the Rust
     * command and the camera pick call it from blocking tasks.
     */
    @JvmStatic
    fun requestCameraPermission(): String {
        // Same rules as notifications: the gate and the launcher's name check
        // guard the single prompt; a busy or failed prompt answers "unknown".
        val activity = activityRef?.get() ?: return "unknown|0"
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            return cameraPermission(activity)
        }
        return permissionRequestRaw(
            promptPermissionOutcome(activity, Manifest.permission.CAMERA),
        ) { cameraPermission(activity) }
    }

    /**
     * Reads the RECORD_AUDIO permission without prompting. Android cannot tell
     * "never asked" from "denied for good", so a persisted marker (as with
     * notifications and the camera) separates notDetermined from denied; a
     * denial stays requestable while the system offers a rationale. The
     * rationale probe needs a real Activity; without one the answer reports
     * unknown rather than guessing.
     */
    @JvmStatic
    fun microphonePermission(context: Context): String {
        return try {
            val granted =
                context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                    PackageManager.PERMISSION_GRANTED
            val activity = activityRef?.get()
            encodeRuntimePermission(
                granted = granted,
                requested = microphoneRequested(context),
                rationale =
                    activity?.shouldShowRequestPermissionRationale(
                        Manifest.permission.RECORD_AUDIO,
                    ) ?: false,
                hasActivity = activity != null,
            )
        } catch (_: Throwable) {
            "unknown|0"
        }
    }

    /**
     * Asks for RECORD_AUDIO through the Activity's launcher and blocks this
     * (worker) thread until the system dialog settles. The "asked" marker is
     * written from the permission result callback, so it only records a dialog
     * that actually reached the user; a timeout keeps the prompt as a
     * late-answer candidate and returns the distinct timeout status. A prompt
     * that never ran or timed out before answering leaves the markers unset
     * and the next attempt may prompt again. Must never run on the UI thread;
     * the Rust command and KeelMedia's recorder call it from blocking tasks.
     */
    @JvmStatic
    fun requestMicrophonePermission(): String {
        // Same rules as camera: the gate and the launcher's name check guard
        // the single prompt; a busy or failed prompt answers "unknown".
        val activity = activityRef?.get() ?: return "unknown|0"
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            return microphonePermission(activity)
        }
        return permissionRequestRaw(
            promptPermissionOutcome(activity, Manifest.permission.RECORD_AUDIO),
        ) { microphonePermission(activity) }
    }

    /**
     * Runs one system permission prompt through the shared launcher and blocks
     * the calling worker thread until it settles. `Unavailable` means the
     * prompt never ran (busy slot, missing launcher, launch failure); `TimedOut`
     * means the dialog may still answer later and is kept as a late candidate.
     * Waiting may only happen on a worker thread.
     */
    internal fun promptPermissionOutcome(
        activity: Activity,
        name: String,
    ): PermissionPromptOutcome {
        if (!permissionRequestGate.tryEnter(PERMISSION_BUSY_WAIT_MS)) {
            return PermissionPromptOutcome.Unavailable
        }
        try {
            val launcher = permissionLauncher ?: return PermissionPromptOutcome.Unavailable
            val latch = CountDownLatch(1)
            val pending = permissionPromptTracker.start(name) { latch.countDown() }
            try {
                activity.runOnUiThread {
                    try {
                        launcher.launch(arrayOf(name))
                    } catch (_: Throwable) {
                        if (permissionPromptTracker.fail(pending)) {
                            latch.countDown()
                        }
                    }
                }
            } catch (_: Throwable) {
                if (permissionPromptTracker.fail(pending)) {
                    latch.countDown()
                }
            }
            if (latch.await(PERMISSION_TIMEOUT_S, TimeUnit.SECONDS)) {
                return permissionPromptTracker.outcomeOf(pending)
            }
            if (permissionPromptTracker.timeout(pending)) {
                // The dialog may still answer; dispatchPermissionResult will
                // match the late permission name and record its markers.
                return PermissionPromptOutcome.TimedOut
            }
            // A result or launch failure claimed the slot just as the wait
            // expired; its callback runs after marker effects, so wait briefly
            // for it before reading the outcome.
            latch.await(PERMISSION_RESULT_SETTLE_MS, TimeUnit.MILLISECONDS)
            return permissionPromptTracker.outcomeOf(pending)
        } finally {
            permissionRequestGate.leave()
        }
    }

    /**
     * Boolean view used by the media recorder: `null` covers busy, launch
     * failure, and timeout, all of which fail closed as BUSY rather than a
     * denial.
     */
    internal fun promptPermission(activity: Activity, name: String): Boolean? =
        when (val outcome = promptPermissionOutcome(activity, name)) {
            is PermissionPromptOutcome.Answered -> outcome.granted
            PermissionPromptOutcome.TimedOut,
            PermissionPromptOutcome.Unavailable -> null
        }

    private fun permissionRationale(activity: Activity, permissionName: String): Boolean =
        permissionRationaleOrFailClosed {
            activity.shouldShowRequestPermissionRationale(permissionName)
        }

    /**
     * Writes the persisted markers for one permission answer using the same
     * cancel/denial rules for active and late results. Prior state is read
     * before writing so a denial after an earlier denial or a revoked grant is
     * never mistaken for a cancel.
     */
    private fun applyPermissionResult(permissionName: String, granted: Boolean) {
        activityRef?.get()?.let { activity ->
            val plan = planPermissionResult(permissionName)
            val requested =
                plan.requestedMarkerKey?.let { permissionRequested(activity, it) } ?: false
            val grantedSeen =
                plan.updatesNotificationGrantedSeen && notificationGrantedSeen(activity)
            val effects = permissionResultEffects(
                permissionName = permissionName,
                granted = granted,
                rationale = permissionRationale(activity, permissionName),
                requested = requested,
                grantedSeen = grantedSeen,
            )
            effects.requestedMarkerKey?.let { key ->
                markPermissionRequested(activity, key)
            }
            effects.notificationGrantedSeen?.let { seen ->
                // The dialog result owns the granted state: a denial
                // clears the revoked-grant hint so the next read reports
                // denied, a grant keeps it set.
                setNotificationGrantedSeen(activity, seen)
            }
        }
    }

    /**
     * Delivers one system permission answer to the single waiting caller, or
     * records it as a late answer for a prompt that timed out earlier. The
     * marker is written in the same segment as the delivery, and only for a
     * dialog that actually reached a decision; a prompt dismissed without a
     * choice (Back/outside) leaves the markers and the notification grant-seen
     * hint untouched so the state stays notDetermined/requestable.
     */
    private fun dispatchPermissionResult(grants: Map<String, Boolean>) {
        val delivery = permissionPromptTracker.deliver(grants)
        if (delivery == null) {
            Log.w("Keel", "ignoring a permission result for an unexpected name")
            return
        }
        applyPermissionResult(delivery.permissionName, delivery.granted)
        delivery.pending?.let { pending -> pending.onResult(delivery.granted) }
    }

    /**
     * Scanner support as "supported|torch": whether the device has any camera,
     * and whether its back camera has a flash. Reads characteristics only and
     * never opens the camera; any failure reports no torch.
     */
    @JvmStatic
    fun scanCapabilities(context: Context): String {
        val supported =
            try {
                context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
            } catch (_: Throwable) {
                false
            }
        if (!supported) {
            return "0|0"
        }
        val torch =
            try {
                val manager =
                    context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
                        ?: return "1|0"
                manager.cameraIdList.any { id ->
                    val characteristics = manager.getCameraCharacteristics(id)
                    characteristics.get(CameraCharacteristics.LENS_FACING) ==
                        CameraCharacteristics.LENS_FACING_BACK &&
                        characteristics.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
                }
            } catch (_: Throwable) {
                false
            }
        return "1|${if (torch) 1 else 0}"
    }

    /** Opens this app's notification settings, falling back to app details. */
    @JvmStatic
    fun openAppSettings(context: Context, notifications: Boolean): Boolean {
        return try {
            val packageName = context.packageName
            tryAppSettingsSpecs(
                appSettingsIntentSpecs(notifications, packageName),
                start = { spec -> context.startActivity(buildAppSettingsIntent(spec)) },
                onFailure = { spec, error ->
                    Log.w(
                        "Keel",
                        "openAppSettings failed at ${spec.action}: ${error.javaClass.simpleName}",
                    )
                },
            )
        } catch (error: Throwable) {
            Log.w("Keel", "openAppSettings failed before start: ${error.javaClass.simpleName}")
            false
        }
    }

    /**
     * Opens a web or mail link in the system handler. The scheme allowlist is
     * enforced only on the Rust side; this method trusts its caller.
     */
    @JvmStatic
    fun openExternal(context: Context, url: String): Boolean {
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            true
        } catch (_: Throwable) {
            false
        }
    }

    external fun nativeComplete(callbackId: Long, code: Int, data: ByteArray?)

    external fun nativeLifecycleEvent(kind: String)

    private fun notifyNativeLifecycle(kind: String) {
        try {
            nativeLifecycleEvent(kind)
        } catch (_: Throwable) {
            // Native side not loaded yet or process tearing down; AppState
            // stays fail-closed until the next authoritative signal.
        }
    }

    private fun start(
        callbackId: Long,
        input: ByteArray,
        encrypt: Boolean,
        replaceExisting: Boolean,
    ) {
        val activity = activityRef?.get() as? FragmentActivity
        if (activity == null) {
            input.fill(0)
            complete(callbackId, RESULT_NOT_CONFIGURED, null)
            return
        }
        activity.runOnUiThread {
            startOnMain(activity, callbackId, input, encrypt, replaceExisting)
        }
    }

    private fun startOnMain(
        activity: FragmentActivity,
        callbackId: Long,
        input: ByteArray,
        encrypt: Boolean,
        replaceExisting: Boolean,
    ) {
        activePrompt?.cancelAuthentication()
        activePrompt = null
        activeCallbackId = callbackId

        try {
            if (encrypt && input.size != MWK_BYTES) {
                input.fill(0)
                complete(callbackId, RESULT_CRYPTO, null)
                return
            }
            if (!encrypt &&
                (input.size != 1 + IV_BYTES + MWK_BYTES + TAG_BYTES ||
                    input[0] != BLOB_VERSION)
            ) {
                input.fill(0)
                complete(callbackId, RESULT_CRYPTO, null)
                return
            }

            val cipher = if (encrypt) {
                wrapCipher(replaceExisting)
            } else {
                val key = getExistingKey() ?: run {
                    input.fill(0)
                    complete(callbackId, RESULT_KEY_INVALIDATED, null)
                    clearActive(callbackId)
                    return
                }
                val cipher = Cipher.getInstance(TRANSFORMATION)
                val iv = input.copyOfRange(1, 1 + IV_BYTES)
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
                cipher
            }
            val plaintext: ByteArray? = if (encrypt) input else null
            val ciphertext: ByteArray? =
                if (encrypt) null else input.copyOfRange(1 + IV_BYTES, input.size)

            val prompt = BiometricPrompt(
                activity,
                ContextCompat.getMainExecutor(activity),
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(
                        result: BiometricPrompt.AuthenticationResult,
                    ) {
                        try {
                            if (plaintext != null) {
                                val ct = cipher.doFinal(plaintext)
                                val iv = cipher.iv
                                if (iv.size != IV_BYTES) {
                                    complete(callbackId, RESULT_CRYPTO, null)
                                } else {
                                    val blob = ByteArray(1 + IV_BYTES + ct.size)
                                    blob[0] = BLOB_VERSION
                                    System.arraycopy(iv, 0, blob, 1, IV_BYTES)
                                    System.arraycopy(ct, 0, blob, 1 + IV_BYTES, ct.size)
                                    ct.fill(0)
                                    complete(callbackId, RESULT_OK, blob)
                                    blob.fill(0)
                                }
                            } else {
                                val clear = cipher.doFinal(ciphertext ?: ByteArray(0))
                                complete(callbackId, RESULT_OK, clear)
                                clear.fill(0)
                            }
                        } catch (_: Throwable) {
                            complete(callbackId, RESULT_CRYPTO, null)
                        } finally {
                            input.fill(0)
                            clearActive(callbackId)
                        }
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        input.fill(0)
                        complete(callbackId, mapError(errorCode), null)
                        clearActive(callbackId)
                    }

                    override fun onAuthenticationFailed() {
                        // One attempt failed; the prompt stays open for retry.
                    }
                },
            )

            activePrompt = prompt
            val info = BiometricPrompt.PromptInfo.Builder()
                .setTitle("Unlock Keel")
                .setNegativeButtonText("Cancel")
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .build()
            prompt.authenticate(info, BiometricPrompt.CryptoObject(cipher))
        } catch (_: KeyPermanentlyInvalidatedException) {
            input.fill(0)
            complete(callbackId, RESULT_KEY_INVALIDATED, null)
            clearActive(callbackId)
        } catch (_: UnrecoverableKeyException) {
            input.fill(0)
            complete(callbackId, RESULT_KEY_INVALIDATED, null)
            clearActive(callbackId)
        } catch (_: Throwable) {
            input.fill(0)
            // Only format validation and doFinal failures above map to CRYPTO
            // (the upper layer treats a CRYPTO unwrap as a dead key and
            // self-heals). Everything caught here is a transient cipher or
            // keystore failure, so it must stay INTERNAL and must not delete
            // the biometric wrap.
            complete(callbackId, RESULT_INTERNAL, null)
            clearActive(callbackId)
        }
    }

    private fun getExistingKey(): SecretKey? {
        val store = KeyStore.getInstance("AndroidKeyStore")
        store.load(null)
        return (store.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey
    }

    private fun getOrCreateKey(): SecretKey {
        getExistingKey()?.let { return it }

        val generator =
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        val builder = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            builder.setUserAuthenticationParameters(
                0,
                KeyProperties.AUTH_BIOMETRIC_STRONG,
            )
        } else {
            @Suppress("DEPRECATION")
            builder.setUserAuthenticationValidityDurationSeconds(-1)
        }
        generator.init(builder.build())
        return generator.generateKey()
    }

    /**
     * Builds an encryption cipher for a wrap.
     *
     * The existing key is never rotated while a previous blob may still be in
     * use. When the platform reports the key as permanently invalidated, the
     * alias is deleted and the wrap is retried exactly once; a second failure
     * is reported as INTERNAL, not as a usable KEY_INVALIDATED result.
     * With no existing wrap (`replaceExisting == false`) an orphan alias is
     * cleared first; a failed delete is best effort and does not block the
     * fresh wrap.
     */
    private fun wrapCipher(replaceExisting: Boolean): Cipher {
        if (!replaceExisting) {
            deleteKeyEntry()
        }
        return try {
            createWrapCipher()
        } catch (_: KeyPermanentlyInvalidatedException) {
            deleteKeyEntry()
            retryWrapCipher()
        } catch (_: UnrecoverableKeyException) {
            deleteKeyEntry()
            retryWrapCipher()
        }
    }

    private fun createWrapCipher(): Cipher {
        val key = getOrCreateKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        return cipher
    }

    private fun retryWrapCipher(): Cipher =
        try {
            createWrapCipher()
        } catch (error: KeyPermanentlyInvalidatedException) {
            throw IllegalStateException("biometric key invalidated after retry", error)
        } catch (error: UnrecoverableKeyException) {
            throw IllegalStateException("biometric key unrecoverable after retry", error)
        }

    private fun complete(callbackId: Long, code: Int, data: ByteArray?) {
        try {
            nativeComplete(callbackId, code, data)
        } catch (_: Throwable) {
            // The native side is gone (process teardown); nothing to deliver.
        }
    }

    private fun clearActive(callbackId: Long) {
        if (activeCallbackId == callbackId) {
            activePrompt = null
            activeCallbackId = 0
        }
    }

    private fun mapError(errorCode: Int): Int = when (errorCode) {
        BiometricPrompt.ERROR_USER_CANCELED,
        BiometricPrompt.ERROR_NEGATIVE_BUTTON,
        BiometricPrompt.ERROR_CANCELED -> RESULT_USER_CANCEL

        BiometricPrompt.ERROR_LOCKOUT -> RESULT_LOCKOUT
        BiometricPrompt.ERROR_LOCKOUT_PERMANENT -> RESULT_LOCKOUT_PERMANENT

        BiometricPrompt.ERROR_NO_BIOMETRICS -> RESULT_NOT_ENROLLED
        BiometricPrompt.ERROR_HW_NOT_PRESENT -> RESULT_NO_HARDWARE
        BiometricPrompt.ERROR_HW_UNAVAILABLE,
        BiometricPrompt.ERROR_SECURITY_UPDATE_REQUIRED -> RESULT_UNSUPPORTED

        BiometricPrompt.ERROR_UNABLE_TO_PROCESS,
        BiometricPrompt.ERROR_TIMEOUT -> RESULT_USER_CANCEL

        else -> RESULT_INTERNAL
    }
}

internal const val KEY_NOTIFICATION_REQUESTED = "notification_requested"
internal const val KEY_CAMERA_REQUESTED = "camera_requested"
internal const val KEY_MICROPHONE_REQUESTED = "microphone_requested"

/** Pure description of one settings intent, testable without an Android Context. */
internal data class AppSettingsIntentSpec(
    val action: String,
    val dataUri: String?,
    val packageExtra: Pair<String, String>?,
    val flags: Int,
)

/** Notifications tries notification settings first, then app details; all others use app details. */
internal fun appSettingsIntentSpecs(
    notifications: Boolean,
    packageName: String,
): List<AppSettingsIntentSpec> {
    val appDetails =
        AppSettingsIntentSpec(
            action = Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            dataUri = "package:$packageName",
            packageExtra = null,
            flags = Intent.FLAG_ACTIVITY_NEW_TASK,
        )
    if (!notifications) {
        return listOf(appDetails)
    }
    return listOf(
        AppSettingsIntentSpec(
            action = Settings.ACTION_APP_NOTIFICATION_SETTINGS,
            dataUri = null,
            packageExtra = Settings.EXTRA_APP_PACKAGE to packageName,
            flags = Intent.FLAG_ACTIVITY_NEW_TASK,
        ),
        appDetails,
    )
}

/** Starts specs in order, stopping at the first success; all failures return false. */
internal fun tryAppSettingsSpecs(
    specs: List<AppSettingsIntentSpec>,
    start: (AppSettingsIntentSpec) -> Unit,
    onFailure: (AppSettingsIntentSpec, Throwable) -> Unit = { _, _ -> },
): Boolean {
    for (spec in specs) {
        try {
            start(spec)
            return true
        } catch (error: Throwable) {
            onFailure(spec, error)
        }
    }
    return false
}

private fun buildAppSettingsIntent(spec: AppSettingsIntentSpec): Intent {
    val intent =
        if (spec.dataUri != null) {
            Intent(spec.action, Uri.parse(spec.dataUri))
        } else {
            Intent(spec.action)
        }
    spec.packageExtra?.let { (key, value) -> intent.putExtra(key, value) }
    if (spec.flags != 0) {
        intent.addFlags(spec.flags)
    }
    return intent
}

/**
 * What dispatchPermissionResult must record for one permission answer: the
 * SharedPreferences marker that remembers the dialog was shown, and whether
 * the notification grant-seen hint also needs updating.
 */
internal data class PermissionResultPlan(
    val requestedMarkerKey: String?,
    val updatesNotificationGrantedSeen: Boolean,
)

internal fun planPermissionResult(permissionName: String): PermissionResultPlan =
    when (permissionName) {
        Manifest.permission.POST_NOTIFICATIONS ->
            PermissionResultPlan(KEY_NOTIFICATION_REQUESTED, updatesNotificationGrantedSeen = true)
        Manifest.permission.CAMERA ->
            PermissionResultPlan(KEY_CAMERA_REQUESTED, updatesNotificationGrantedSeen = false)
        Manifest.permission.RECORD_AUDIO ->
            PermissionResultPlan(KEY_MICROPHONE_REQUESTED, updatesNotificationGrantedSeen = false)
        else -> PermissionResultPlan(null, updatesNotificationGrantedSeen = false)
    }

/**
 * Reads the system rationale probe, failing closed to a denial when the probe
 * throws instead of treating the result as a cancelled prompt.
 */
internal fun permissionRationaleOrFailClosed(read: () -> Boolean): Boolean {
    return try {
        read()
    } catch (_: Throwable) {
        true
    }
}

/**
 * Whether a permission result with `granted=false` was a cancelled prompt
 * rather than a denial. Android's dialog returns granted=false both when the
 * user taps Deny and when they dismiss it with Back or outside. A first denial
 * sets shouldShowRequestPermissionRationale; a cancel never does. Later
 * permanent denials and denials after a revoked grant report rationale=false,
 * but they carry prior state (requested marker or notification grant-seen), so
 * only a false result with neither rationale nor prior state is a cancel.
 */
internal fun isPermissionResultDismissed(
    granted: Boolean,
    rationale: Boolean,
    hadPriorState: Boolean,
): Boolean = !granted && !rationale && !hadPriorState

/**
 * What dispatchPermissionResult must record for one permission answer. Both
 * fields are null for a dismissed prompt so neither the requested marker nor
 * the notification grant-seen hint changes; `notificationGrantedSeen` is null
 * for non-notification permissions and for dismissed prompts. `grantedSeen`
 * only counts as prior state for notifications.
 */
internal data class PermissionResultEffects(
    val requestedMarkerKey: String?,
    val notificationGrantedSeen: Boolean?,
)

internal fun permissionResultEffects(
    permissionName: String,
    granted: Boolean,
    rationale: Boolean,
    requested: Boolean,
    grantedSeen: Boolean,
): PermissionResultEffects {
    val plan = planPermissionResult(permissionName)
    val hadPriorState =
        requested || (plan.updatesNotificationGrantedSeen && grantedSeen)
    if (isPermissionResultDismissed(granted, rationale, hadPriorState)) {
        return PermissionResultEffects(null, null)
    }
    return PermissionResultEffects(
        requestedMarkerKey = plan.requestedMarkerKey,
        notificationGrantedSeen =
            if (plan.updatesNotificationGrantedSeen) granted else null,
    )
}

/**
 * Runs the native notification clear only when the caller is foreground and
 * the shell generation still matches the captured value. Kept as a pure seam
 * so the foreground, generation and failure gates are unit-testable without
 * an Android NotificationManager.
 */
internal fun clearDeliveredNotificationsIfCurrent(
    foreground: Boolean,
    currentGeneration: Long,
    expectedGeneration: Long,
    cancelAll: () -> Unit,
): Boolean {
    if (!foreground || currentGeneration != expectedGeneration) return false
    return try {
        cancelAll()
        true
    } catch (_: Throwable) {
        false
    }
}

/**
 * Encodes the API 33+ notification permission as "status|canRequest". A prior
 * grant whose permission disappeared without an in-app dialog denial is an
 * external revocation and stays requestable; `rationale` is only read for a
 * recorded denial.
 */
internal fun encodeNotificationPermission(
    granted: Boolean,
    enabled: Boolean,
    requested: Boolean,
    grantedSeen: Boolean,
    rationale: () -> Boolean,
): String = when {
    granted -> "${if (enabled) "granted" else "denied"}|0"
    grantedSeen -> "notDetermined|1"
    !requested -> "notDetermined|1"
    else -> "denied|${if (rationale()) 1 else 0}"
}

/**
 * Encodes a runtime permission as "status|canRequest". Android cannot tell
 * "never asked" from "denied for good", so `requested` (a persisted marker)
 * separates notDetermined from denied; a denial stays requestable while the
 * system offers a rationale. Without an Activity the app cannot show the
 * dialog, so the state is reported as unknown.
 */
internal fun encodeRuntimePermission(
    granted: Boolean,
    requested: Boolean,
    rationale: Boolean,
    hasActivity: Boolean,
): String = when {
    granted -> "granted|0"
    !hasActivity -> "unknown|0"
    !requested -> "notDetermined|1"
    else -> "denied|${if (rationale) 1 else 0}"
}

/**
 * Camera wrapper kept for existing callers/tests; camera and microphone share
 * the same runtime-permission encoding.
 */
internal fun encodeCameraPermission(
    granted: Boolean,
    requested: Boolean,
    rationale: Boolean,
    hasActivity: Boolean,
): String = encodeRuntimePermission(granted, requested, rationale, hasActivity)

/** Lowercase SHA-256 hex of clipboard text; matches the Rust marker. */
internal fun clipboardTextHash(text: String): String =
    MessageDigest
        .getInstance("SHA-256")
        .digest(text.toByteArray(Charsets.UTF_8))
        .joinToString("") { byte ->
            // Locale.ROOT keeps %x ASCII: localized digits would never match
            // the Rust side's lowercase hex.
            String.format(Locale.ROOT, "%02x", byte.toInt() and 0xFF)
        }

/** Outcome of one conditional-clear attempt: whether to clear and what stays pending. */
internal data class ClipboardClearStep(val clear: Boolean, val pending: String?)

/**
 * Pure decision for the conditional clipboard clear, split out of
 * [KeelPlatform] so the background-transition race is unit-testable without
 * Android framework classes.
 *
 * - Not resumed or not focused: remember [expectedHash] for the return retry.
 * - Resumed and focused but the clip reads null/empty: during a background
 *   transition the focus flag can still read true while the system already
 *   hides the clip. Remember the hash on a first attempt; a retry
 *   ([dropWhenUnreadable]) that still reads nothing drops it instead of
 *   pending forever.
 * - Different text: the user copied something else — drop the pending hash,
 *   never clear.
 * - Matching hash: clear and empty the pending slot.
 */
internal fun decideClipboardClear(
    expectedHash: String,
    pending: String?,
    foreground: Boolean,
    focused: Boolean,
    dropWhenUnreadable: Boolean,
    clipText: String?,
    hash: (String) -> String,
): ClipboardClearStep {
    if (!foreground || !focused) {
        return ClipboardClearStep(clear = false, pending = expectedHash)
    }
    if (clipText.isNullOrEmpty()) {
        val next =
            if (dropWhenUnreadable) {
                if (pending == expectedHash) null else pending
            } else {
                expectedHash
            }
        return ClipboardClearStep(clear = false, pending = next)
    }
    if (hash(clipText) != expectedHash) {
        return ClipboardClearStep(
            clear = false,
            pending = if (pending == expectedHash) null else pending,
        )
    }
    return ClipboardClearStep(clear = true, pending = null)
}

/** Pure secure-flag request state; unit-testable without Android framework. */
internal class SecureFlagState {
    @Volatile
    private var requested = false

    val isRequested: Boolean
        get() = requested

    @Synchronized
    fun commit(secure: Boolean, apply: (Boolean) -> Boolean): Boolean {
        val applied = try {
            apply(secure)
        } catch (_: Throwable) {
            false
        }
        if (applied) {
            requested = secure
        }
        return applied
    }

    @Synchronized
    internal fun resetForTest() {
        requested = false
    }
}
