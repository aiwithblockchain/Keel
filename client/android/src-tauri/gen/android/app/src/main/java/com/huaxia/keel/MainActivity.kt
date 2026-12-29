package com.huaxia.keel

import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : TauriActivity() {
  /**
   * The only back path. It is always enabled and added after `super.onCreate`,
   * so it is the newest dispatcher callback and the one the system invokes.
   *
   * Staying enabled also covers an Activity recreate: Tauri's plugin callback
   * is not re-registered on the new dispatcher, and without an enabled
   * callback the system would finish the app on BACK. Because this callback
   * always consumes the press, Tauri's `onBackButtonPress` never double-fires
   * (the dispatcher only calls the most recently added enabled callback).
   */
  private val backCallback = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      handleBack()
    }
  }

  /**
   * Current WebView, captured through Wry's `onWebViewCreate`. Wry re-creates
   * the WebView for every Activity create (including config-change recreates)
   * and calls the hook before loading the page and calling `setContentView`,
   * so this tracks the live instance instead of the previous Activity's WebView.
   */
  private var webView: WebView? = null

  /** Last style/background applied to this instance; repeated values are a no-op. */
  private var appliedSystemBars: AppliedSystemBars? = null

  /** Non-null while one press is being resolved. Doubles as the de-dupe guard
   * for repeated presses and as the token that settles a press exactly once. */
  private var backToken: Any? = null
  private var backTimeout: Runnable? = null
  private val mainHandler = Handler(Looper.getMainLooper())

  override fun onCreate(savedInstanceState: Bundle?) {
    // Must finish before super.onCreate enters Wry and creates the WebView.
    // The process guard prevents a recreated Activity from deleting a
    // directory that this process's WebView may already be using.
    if (WEBVIEW_DISK_SCRUB_ONCE.compareAndSet(false, true)) {
      val outcome = KeelWebViewDiskScrub.run(File(applicationInfo.dataDir))
      if (outcome == KeelWebViewDiskScrubOutcome.FAILED) {
        Log.e("Keel", "WebView disk scrub did not verify; retry stays pending")
      }
    }
    // Replay a remembered FLAG_SECURE before super.onCreate creates the
    // WebView, so a recreated export page cannot paint plaintext unprotected.
    KeelPlatform.restoreSecure(this)
    // Draft cleanup is not this Activity's job: the shell's startup
    // maintenance runs it under the storage fence before the command channel
    // opens (design v7 §5.4), and onDestroy hands the rest to RunEvent::Exit.
    // The launch theme follows DayNight; the first frame follows the
    // effective style (runtime request first, then the appearance switch's
    // uiMode selection while enabled). A recreated Activity remembers a fixed
    // dark surface instead of falling back.
    KeelSystemBars.attach(this)
    KeelPasteMenu.attach(this)
    applySystemBars(
      KeelSystemBars.desiredDarkFor(
        uiMode = resources.configuration.uiMode,
        appearanceEnabled = appearanceEnabled(),
      ),
    )
    // Edge-to-edge delivers the IME inset instead of resizing the window;
    // KeelPlatform shrinks the content area by that inset. adjustResize keeps
    // the system from panning the window on top of that.
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    super.onCreate(savedInstanceState)
    // Registered after Tauri's own callbacks so it is the newest enabled one.
    onBackPressedDispatcher.addCallback(backCallback)
    KeelPlatform.bindBackCallback(backCallback)
    // A saved state means a recreate or a process restore: the WebView is
    // about to reload, so swallow back until the page is up again. A fresh
    // launch keeps today's behavior and still exits on back.
    if (savedInstanceState != null) {
      KeelPlatform.armBackGuard()
    } else {
      KeelPlatform.resetBackGuard()
    }
    KeelPlatform.attach(this)
    // Cold start from an FCM notification click: consume/clear markers and
    // wake Rust (buffered until core_init so the UI listener is ready). Run
    // even when savedInstanceState is non-null (task/process restore can
    // bring a fresh click); KeelPush dedupes already-consumed message markers
    // so recreating/restoring the same intent never wakes twice.
    KeelPush.handleClickIntent(this, intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    KeelPush.handleClickIntent(this, intent)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    // screenSize/screenLayout are handled in place (manifest configChanges),
    // so a visible callout would keep stale window coordinates after a
    // split-screen, fold or resize transition.
    KeelPasteMenu.dismiss()
    // uiMode is in configChanges, so the Activity is not recreated; resync the
    // remembered runtime style, or the DayNight default driven by the
    // appearance switch.
    applySystemBars(
      KeelSystemBars.desiredDarkFor(
        uiMode = newConfig.uiMode,
        appearanceEnabled = appearanceEnabled(),
      ),
    )
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    this.webView = webView
    // Android WebView paints its own default white/black backdrop until the
    // renderer reports a page background; set the effective theme color here,
    // before Wry loads the page and attaches the WebView, so the first frame
    // never flashes white in light mode or pure black in dark mode.
    webView.setBackgroundColor(effectiveWebViewBackgroundArgb())
    lockWebViewZoom(webView)
    applyNativeWebViewSettings(webView)
    // Registers the console bridge before wry loads the page, so the shim is
    // in place for the first document. A recreated Activity re-registers on
    // its own WebView here.
    KeelConsole.install(webView)
    // Same timing for the system-bars bridge: page scripts can sync the
    // effective theme as soon as they mount, and a recreated WebView gets the
    // interface again.
    KeelSystemBars.install(webView)
    KeelPasteMenu.install(webView)
    val previousFocusListener = webView.onFocusChangeListener
    webView.setOnFocusChangeListener { view, hasFocus ->
      previousFocusListener?.onFocusChange(view, hasFocus)
      if (!hasFocus) KeelPasteMenu.dismiss()
    }
    // The shell publishes the navigation/gesture inset to CSS on this
    // instance; a recreated Activity re-binds the new WebView here.
    KeelPlatform.bindWebView(webView)
  }

  /**
   * The viewport meta alone does not stop pinch/double-tap zoom in every
   * Android WebView, so disable the native controls too and drop any scale a
   * restored instance may carry back in.
   */
  private fun lockWebViewZoom(webView: WebView) {
    webView.settings.apply {
      setSupportZoom(false)
      setBuiltInZoomControls(false)
      setDisplayZoomControls(false)
    }
    if (webView.scale != 1f) {
      webView.zoomBy(1f / webView.scale)
    }
  }

  /**
   * Stops WebView-only chrome from showing through: system overscroll
   * glow/stretch, root scrollbars, and the autofill picker. minSdk is 30, so
   * the API 26 autofill property needs no version guard.
   */
  private fun applyNativeWebViewSettings(webView: WebView) {
    webView.overScrollMode = View.OVER_SCROLL_NEVER
    webView.isVerticalScrollBarEnabled = false
    webView.isHorizontalScrollBarEnabled = false
    webView.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
  }

  private fun appearanceEnabled(): Boolean =
    resources.getBoolean(R.bool.keel_appearance_enabled)

  private fun effectiveWebViewBackgroundArgb(): Int =
    KeelSystemBars.desiredBackgroundArgb(
      uiMode = resources.configuration.uiMode,
      appearanceEnabled = appearanceEnabled(),
      keelNavy = ContextCompat.getColor(this, R.color.keel_navy),
      keelLightBackground = ContextCompat.getColor(this, R.color.keel_light_background),
    )

  /**
   * Applies the system-bar tone and window background on the main thread.
   * `dark` means a dark surface behind the bars: light icons and the brand
   * navy window backdrop (#0B1220, including behind the scanner's transparent
   * WebView); `false` restores dark icons and the light window backdrop
   * (#FFFFFF), independent of the current uiMode. Repeated identical requests
   * are a no-op.
   */
  internal fun applySystemBars(dark: Boolean) {
    if (Looper.myLooper() != Looper.getMainLooper()) {
      mainHandler.post {
        if (!isFinishing && !isDestroyed) applySystemBars(dark)
      }
      return
    }
    if (isFinishing || isDestroyed) return
    val background = systemBarBackgroundArgb(
      dark,
      ContextCompat.getColor(this, R.color.keel_navy),
      ContextCompat.getColor(this, R.color.keel_light_background),
    )
    val next = AppliedSystemBars(dark, background)
    if (!shouldApplySystemBars(appliedSystemBars, next)) return
    val style = when (systemBarTone(dark)) {
      SystemBarTone.DarkSurfaceLightIcons -> SystemBarStyle.dark(Color.TRANSPARENT)
      SystemBarTone.LightSurfaceDarkIcons ->
        SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
    }
    try {
      enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
      window.setBackgroundDrawable(ColorDrawable(background))
      appliedSystemBars = next
    } catch (_: Throwable) {
      // Best effort: a failed chrome sync must not break the page or Activity.
    }
  }

  override fun onPause() {
    // The outgoing instance can still receive the press while a recreate is in
    // flight; arm the shared guard from there too.
    if (isChangingConfigurations) KeelPlatform.armBackGuard()
    KeelPasteMenu.dismiss()
    super.onPause()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (!hasFocus) {
      KeelPasteMenu.dismiss()
    }
    // Android hides the clipboard from an unfocused app, so a conditional
    // clear issued while backgrounding is retried here once focus returns.
    KeelPlatform.onWindowFocusChanged(hasFocus)
  }

  override fun onDestroy() {
    // Drop this instance's back state so a late timeout/evaluate on the old
    // Activity cannot settle after it is gone, and cancel any pending timeout.
    webView = null
    backToken = null
    mainHandler.removeCallbacksAndMessages(null)
    KeelSystemBars.detach(this)
    KeelPasteMenu.detach(this)
    KeelPlatform.detach(this)
    super.onDestroy()
  }

  private fun handleBack() {
    KeelPasteMenu.dismiss()
    // During a boot/reload window the WebView is not up yet; swallow the press.
    if (KeelPlatform.consumeBackWhileBooting()) return
    // A press is already being resolved; ignore repeats until it settles.
    if (backToken != null) return

    val token = Any()
    backToken = token
    val view = webView
    if (view == null) {
      settleBack(token, consumed = false, view = null)
      return
    }

    val timeout = Runnable { settleBack(token, consumed = false, view = view) }
    backTimeout = timeout
    mainHandler.postDelayed(timeout, BACK_JS_TIMEOUT_MS)
    try {
      view.evaluateJavascript(BACK_JS) { value ->
        settleBack(token, consumed = value?.trim()?.trim('"') == "true", view = view)
      }
    } catch (_: Throwable) {
      settleBack(token, consumed = false, view = view)
    }
  }

  /**
   * Settles one press exactly once: whichever of the JS callback and the
   * timeout arrives first wins. `consumed` true means JS handled it and the
   * app state is left untouched; otherwise back must never be a no-op, so we
   * recall native behavior. A missing WebView, a null/exception JS result and
   * the timeout all fall through to the same native path.
   */
  private fun settleBack(token: Any, consumed: Boolean, view: WebView?) {
    if (backToken !== token) return
    backToken = null
    backTimeout?.let { mainHandler.removeCallbacks(it) }
    backTimeout = null
    if (consumed) return
    // A late timeout/callback can still reach an Activity that is going away;
    // never touch the WebView or finish it from that state.
    if (isFinishing || isDestroyed) return
    val canGoBack = try {
      view?.canGoBack() == true
    } catch (_: Throwable) {
      false
    }
    if (canGoBack) {
      try {
        view?.goBack()
        return
      } catch (_: Throwable) {
        // Fall through to finish rather than leaving BACK a no-op.
      }
    }
    finishAffinity()
  }

  companion object {
    private val WEBVIEW_DISK_SCRUB_ONCE = AtomicBoolean(false)

    /** JS must answer within this window; otherwise back falls through so a
     * missing or hung handler can never make BACK a no-op. */
    private const val BACK_JS_TIMEOUT_MS = 300L
    private const val BACK_JS =
      "(function(){try{return !!(window.__keelBack && window.__keelBack());}catch(e){return false;}})()"
  }
}
