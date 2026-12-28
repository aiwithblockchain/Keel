package com.huaxia.keel

import android.content.res.Configuration
import android.webkit.JavascriptInterface
import android.webkit.WebView
import java.lang.ref.WeakReference

/**
 * Pure appearance decisions for the native system bars and window background.
 *
 * `dark` means the surface behind the bars is dark (dark theme or a fixed dark
 * surface such as the scanner overlay or full-screen viewer), so the shell
 * draws light icons and the #0B1220 window backdrop; `false` asks for dark
 * icons on the light #FFFFFF window background.
 */
internal enum class SystemBarTone {
    DarkSurfaceLightIcons,
    LightSurfaceDarkIcons,
}

internal fun systemBarTone(darkSurface: Boolean): SystemBarTone =
    if (darkSurface) SystemBarTone.DarkSurfaceLightIcons
    else SystemBarTone.LightSurfaceDarkIcons

internal fun isNightUiMode(uiMode: Int): Boolean =
    (uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

/**
 * A runtime request from the shared UI (effective theme or fixed dark surface)
 * wins over everything. Without one, the appearance switch enabled (the
 * current flipped state) lets DayNight (uiMode) pick the initial surface;
 * while disabled it pins dark so a system-light launch cannot flash light
 * chrome against the dark UI. A remembered request is also used by a
 * recreated Activity so a fixed dark surface does not fall back to light.
 */
internal fun effectiveSystemBarDark(
    requestedDark: Boolean?,
    uiMode: Int,
    appearanceEnabled: Boolean,
): Boolean = requestedDark ?: if (appearanceEnabled) isNightUiMode(uiMode) else true

internal fun systemBarBackgroundArgb(
    darkSurface: Boolean,
    keelNavy: Int,
    keelLightBackground: Int,
): Int = if (darkSurface) keelNavy else keelLightBackground

/**
 * WebView's pre-content fallback background: the same effective-theme colour
 * as the window backdrop, so WebView never paints its own white/black default.
 */
internal fun webViewInitialBackgroundArgb(
    requestedDark: Boolean?,
    uiMode: Int,
    appearanceEnabled: Boolean,
    keelNavy: Int,
    keelLightBackground: Int,
): Int = systemBarBackgroundArgb(
    effectiveSystemBarDark(requestedDark, uiMode, appearanceEnabled),
    keelNavy,
    keelLightBackground,
)

internal data class AppliedSystemBars(
    val darkSurface: Boolean,
    val backgroundArgb: Int,
)

internal fun shouldApplySystemBars(
    previous: AppliedSystemBars?,
    next: AppliedSystemBars,
): Boolean = previous != next

/**
 * Decides what a runtime bridge call does: the request is always remembered so
 * a call made while no Activity is attached is applied by the next onCreate;
 * only an attached Activity applies it immediately.
 */
internal data class SystemBarRequestDecision(
    val requestedDark: Boolean?,
    val applyNow: Boolean,
)

internal fun decideSystemBarRequest(
    requestedDark: Boolean,
    hasActivity: Boolean,
): SystemBarRequestDecision =
    SystemBarRequestDecision(
        requestedDark = requestedDark,
        applyNow = hasActivity,
    )

/**
 * Synchronous JS bridge for MainActivity's system bar and window background
 * style. The shared UI calls `window.keelSystemBars.setDark(dark)`; work is
 * best effort and never throws back into the page.
 */
object KeelSystemBars {
    private const val BRIDGE_NAME = "keelSystemBars"

    /** Last runtime request; null until the page first syncs its theme. */
    @Volatile
    private var requestedDark: Boolean? = null

    @Volatile
    private var activityRef: WeakReference<MainActivity>? = null

    /** Called from MainActivity.onCreate before the WebView/page can run. */
    @JvmStatic
    fun attach(activity: MainActivity) {
        activityRef = WeakReference(activity)
    }

    @JvmStatic
    fun detach(activity: MainActivity) {
        if (activityRef?.get() === activity) {
            activityRef = null
        }
    }

    /**
     * Initial or recreated Activity style: a runtime request wins; without
     * one the appearance switch selects DayNight (uiMode) when enabled, or
     * pins dark while disabled.
     */
    @JvmStatic
    fun desiredDarkFor(uiMode: Int, appearanceEnabled: Boolean): Boolean =
        effectiveSystemBarDark(requestedDark, uiMode, appearanceEnabled)

    /**
     * Current effective surface tone for transient shell-owned UI (such as
     * the paste callout), using the same remembered request as the chrome.
     */
    @JvmStatic
    fun currentDarkSurface(uiMode: Int, appearanceEnabled: Boolean): Boolean =
        effectiveSystemBarDark(requestedDark, uiMode, appearanceEnabled)

    /** Effective theme background for WebView's initial fallback paint. */
    @JvmStatic
    fun desiredBackgroundArgb(
        uiMode: Int,
        appearanceEnabled: Boolean,
        keelNavy: Int,
        keelLightBackground: Int,
    ): Int = webViewInitialBackgroundArgb(
        requestedDark = requestedDark,
        uiMode = uiMode,
        appearanceEnabled = appearanceEnabled,
        keelNavy = keelNavy,
        keelLightBackground = keelLightBackground,
    )

    /** Registers the interface before wry loads the page; re-run per WebView. */
    @JvmStatic
    fun install(webView: WebView) {
        try {
            webView.addJavascriptInterface(this, BRIDGE_NAME)
        } catch (_: Throwable) {
            // A WebView that cannot expose the bridge keeps the current chrome.
        }
    }

    /**
     * Called from JavaScript on the WebView's JavaBridge thread. MainActivity
     * marshals the UI work to the main thread; a call made while detached is
     * remembered for the next Activity instead of crashing.
     */
    @JavascriptInterface
    fun setDark(dark: Boolean) {
        val activity = activityRef?.get()
        val decision = decideSystemBarRequest(dark, hasActivity = activity != null)
        requestedDark = decision.requestedDark
        if (!decision.applyNow || activity == null) {
            return
        }
        try {
            activity.applySystemBars(dark)
        } catch (_: Throwable) {
            // Best effort: a destroyed or invalid Activity must not crash the page.
        }
    }
}
