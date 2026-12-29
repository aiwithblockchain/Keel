package com.huaxia.keel

import android.app.Activity
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.roundToInt

internal data class PasteMenuBounds(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
)

internal data class PasteMenuPlacement(
    val x: Int,
    val y: Int,
    val placedAbove: Boolean,
)

/**
 * Places the paste callout near the caret. Anchor values are viewport CSS
 * pixels; density and the WebView's screen origin convert them to screen
 * pixels. The callout is centered on the caret, clamped to the visible safe
 * bounds, and flips above the caret when there is not enough room below.
 */
internal fun placePasteMenuNearCaret(
    anchorX: Double,
    anchorY: Double,
    anchorWidth: Double,
    anchorHeight: Double,
    density: Float,
    webViewLeft: Int,
    webViewTop: Int,
    popupWidth: Int,
    popupHeight: Int,
    available: PasteMenuBounds,
    marginPx: Int,
    gapPx: Int,
): PasteMenuPlacement? {
    if (!anchorX.isFinite() || !anchorY.isFinite() ||
        !anchorWidth.isFinite() || !anchorHeight.isFinite()
    ) {
        return null
    }
    if (!density.isFinite() || density <= 0f) return null
    if (anchorWidth <= 0.0 || anchorHeight <= 0.0) return null
    if (popupWidth <= 0 || popupHeight <= 0) return null
    if (marginPx < 0 || gapPx < 0) return null
    if (available.right <= available.left || available.bottom <= available.top) return null

    val minX = available.left + marginPx
    val maxX = available.right - popupWidth - marginPx
    val minY = available.top + marginPx
    val maxY = available.bottom - popupHeight - marginPx
    if (maxX < minX || maxY < minY) return null

    val centerX = webViewLeft + (anchorX + anchorWidth / 2.0) * density
    val caretTop = webViewTop + anchorY * density
    val caretBottom = webViewTop + (anchorY + anchorHeight) * density
    if (!centerX.isFinite() || !caretTop.isFinite() || !caretBottom.isFinite()) return null

    val x = (centerX - popupWidth / 2.0).roundToInt().coerceIn(minX, maxX)
    val belowY = caretBottom + gapPx
    val aboveY = caretTop - gapPx - popupHeight
    return when {
        belowY <= maxY.toDouble() ->
            PasteMenuPlacement(
                x = x,
                y = belowY.roundToInt().coerceIn(minY, maxY),
                placedAbove = false,
            )
        aboveY >= minY.toDouble() ->
            PasteMenuPlacement(
                x = x,
                y = aboveY.roundToInt().coerceIn(minY, maxY),
                placedAbove = true,
            )
        else -> null
    }
}

/** JSON string literal safe to splice into an evaluateJavascript snippet. */
internal fun jsonQuoteForScript(text: String): String {
    val out = StringBuilder(text.length + 8)
    out.append('"')
    for (ch in text) {
        when (ch) {
            '"' -> out.append("\\\"")
            '\\' -> out.append("\\\\")
            '\b' -> out.append("\\b")
            '\u000C' -> out.append("\\f")
            '\n' -> out.append("\\n")
            '\r' -> out.append("\\r")
            '\t' -> out.append("\\t")
            '\u2028' -> out.append("\\u2028")
            '\u2029' -> out.append("\\u2029")
            else ->
                if (ch < ' ') {
                    out.append("\\u")
                    out.append(ch.code.toString(16).padStart(4, '0'))
                } else {
                    out.append(ch)
                }
        }
    }
    out.append('"')
    return out.toString()
}

internal const val PASTE_PASSWORD_INPUT_TYPE = "password"
internal val PASTE_TEXT_INPUT_TYPES =
    listOf("text", "search", "tel", "url", "email", "number")
internal val PASTE_SENSITIVE_AUTOCOMPLETE_TOKENS =
    listOf("current-password", "new-password", "one-time-code")
internal const val PASTE_SENSITIVE_AUTOCOMPLETE_PREFIX = "cc-"

private fun isSensitiveAutocompleteToken(token: String): Boolean =
    token in PASTE_SENSITIVE_AUTOCOMPLETE_TOKENS ||
        token.startsWith(PASTE_SENSITIVE_AUTOCOMPLETE_PREFIX)

internal fun isSensitiveAutocomplete(autocomplete: String?): Boolean {
    val raw = autocomplete ?: return false
    return raw.lowercase()
        .trim()
        .split(Regex("\\s+"))
        .any { isSensitiveAutocompleteToken(it) }
}

internal fun isPasteTargetAllowed(
    tagName: String?,
    disabled: Boolean,
    readOnly: Boolean,
    inputType: String?,
    autocomplete: String?,
): Boolean {
    val tag = tagName?.uppercase() ?: return false
    if (tag != "INPUT" && tag != "TEXTAREA") return false
    if (disabled || readOnly) return false
    if (tag == "INPUT") {
        val normalizedType = (inputType ?: "text").lowercase().ifEmpty { "text" }
        if (normalizedType == PASTE_PASSWORD_INPUT_TYPE ||
            normalizedType !in PASTE_TEXT_INPUT_TYPES
        ) {
            return false
        }
    }
    return !isSensitiveAutocomplete(autocomplete)
}

internal fun pasteBindingMatches(activeToken: String?, expectedToken: String?): Boolean =
    !expectedToken.isNullOrEmpty() && activeToken == expectedToken

private const val PASTE_BRIDGE_NAME = "keelPasteMenu"

private val PASTE_ALLOWED_INPUT_TYPES_JS: String =
    PASTE_TEXT_INPUT_TYPES.joinToString("||") { "type==='$it'" }

private val PASTE_SENSITIVE_TOKENS_JS: String =
    PASTE_SENSITIVE_AUTOCOMPLETE_TOKENS.joinToString("||") { "p==='$it'" }

private val PASTE_TARGET_CHECKS_JS: String =
    "function allowed(e){" +
        "if(!e||!e.isConnected)return false;" +
        "var tag=e.tagName;" +
        "if(tag!=='INPUT'&&tag!=='TEXTAREA')return false;" +
        "if(e.disabled||e.readOnly)return false;" +
        "if(tag==='INPUT'){" +
        "var type=(e.type||'text').toLowerCase();" +
        "if(type==='$PASTE_PASSWORD_INPUT_TYPE')return false;" +
        "if(!($PASTE_ALLOWED_INPUT_TYPES_JS))return false;" +
        "}" +
        "var ac=e.getAttribute('autocomplete');" +
        "if(ac){" +
        "var parts=ac.toLowerCase().split(/\\s+/);" +
        "for(var i=0;i<parts.length;i++){" +
        "var p=parts[i];" +
        "if($PASTE_SENSITIVE_TOKENS_JS||p.indexOf('$PASTE_SENSITIVE_AUTOCOMPLETE_PREFIX')===0)return false;" +
        "}" +
        "}" +
        "return true;" +
        "}"

internal fun pasteBindScript(targetToken: String): String =
    "(function(){" +
        PASTE_TARGET_CHECKS_JS +
        "var e=document.activeElement;" +
        "if(!allowed(e))return false;" +
        "var t=" + jsonQuoteForScript(targetToken) + ";" +
        "if(!t)return false;" +
        "try{Object.defineProperty(e,'__keelPasteTarget',{value:t,configurable:true,writable:true,enumerable:false});}" +
        "catch(err){return false;}" +
        "if(e.__keelPasteTarget!==t)return false;" +
        "window.__keelPasteGuard={token:t,el:e};" +
        "return true;})()"

internal fun pasteInsertScript(text: String, targetToken: String): String =
    "(function(){" +
        PASTE_TARGET_CHECKS_JS +
        "var e=document.activeElement;" +
        "if(!allowed(e))return false;" +
        "var expected=" + jsonQuoteForScript(targetToken) + ";" +
        "if(!expected)return false;" +
        "if(e.__keelPasteTarget!==expected)return false;" +
        "var guard=window.__keelPasteGuard;" +
        "if(!guard||guard.token!==expected||guard.el!==e)return false;" +
        "try{delete e.__keelPasteTarget;}catch(err){e.__keelPasteTarget=null;}" +
        "window.__keelPasteGuard=null;" +
        "try{return document.execCommand('insertText',false," +
        jsonQuoteForScript(text) +
        ");}catch(err){return false;}})()"

internal fun pasteClearBindingScript(targetToken: String): String =
    "(function(){" +
        "var t=" + jsonQuoteForScript(targetToken) + ";" +
        "if(!t)return false;" +
        "var g=window.__keelPasteGuard;" +
        "if(g&&g.token===t){" +
        "if(g.el){try{delete g.el.__keelPasteTarget;}catch(err){g.el.__keelPasteTarget=null;}}" +
        "window.__keelPasteGuard=null;" +
        "}" +
        "var e=document.activeElement;" +
        "if(e&&e.__keelPasteTarget===t){" +
        "try{delete e.__keelPasteTarget;}catch(err){e.__keelPasteTarget=null;}" +
        "}" +
        "return true;})()"

private val PASTE_DISMISS_SHIM: String =
    "(function(){" +
        "if(window.__keelPasteGuardWired)return;" +
        "var bridge=window." + PASTE_BRIDGE_NAME + ";" +
        "if(!bridge||typeof bridge.dismissFromPage!=='function')return;" +
        "function dismiss(){" +
        "try{window.__keelPasteGuard=null;bridge.dismissFromPage();}catch(e){}" +
        "}" +
        "function bound(){" +
        "var g=window.__keelPasteGuard;return g&&g.el?g.el:null;" +
        "}" +
        "document.addEventListener('focusout',function(){dismiss();},true);" +
        "document.addEventListener('focusin',function(){dismiss();},true);" +
        "document.addEventListener('pointerdown',function(e){var b=bound();if(b&&e.target!==b&&!b.contains(e.target))dismiss();},true);" +
        "document.addEventListener('visibilitychange',function(){if(bound()&&document.visibilityState!=='visible')dismiss();},true);" +
        "window.addEventListener('pagehide',function(){if(bound())dismiss();},true);" +
        "window.addEventListener('popstate',function(){if(bound())dismiss();},true);" +
        "window.addEventListener('hashchange',function(){if(bound())dismiss();},true);" +
        "window.__keelPasteGuardWired=true;" +
        "})();"

internal fun pasteDismissScript(): String = PASTE_DISMISS_SHIM

/**
 * Native Paste callout for focused editable fields on Android (New chat
 * address field). The shared UI posts the caret box to
 * `window.keelPasteMenu.present(...)`; the shell binds the currently focused
 * editable element, shows a small rounded callout below (or above) the caret,
 * and on tap reads the clipboard and inserts the text only if that exact
 * target is still focused and non-sensitive. Clipboard contents are read only
 * after the user taps Paste.
 */
object KeelPasteMenu {
    private const val BRIDGE_NAME = PASTE_BRIDGE_NAME

    // Mirror the shared UI light/dark semantic surfaces and text tokens.
    private const val LIGHT_SURFACE = 0xFFFFFFFF.toInt()
    private const val DARK_SURFACE = 0xFF1B2638.toInt()
    private const val LIGHT_TEXT = 0xFF0B1220.toInt()
    private const val DARK_TEXT = 0xFFE9F4F2.toInt()
    private const val LIGHT_STROKE = 0x1F0B1220
    private const val DARK_STROKE = 0x21E9F4F2
    private const val LIGHT_RIPPLE = 0x140B1220
    private const val DARK_RIPPLE = 0x24E9F4F2

    private val mainHandler = Handler(Looper.getMainLooper())
    private val stateLock = Any()
    private val presentationGeneration = AtomicLong(0)
    private val bindingCounter = AtomicLong(0)

    @Volatile
    private var activityRef: WeakReference<MainActivity>? = null

    @Volatile
    private var webViewRef: WeakReference<WebView>? = null

    private var popup: PopupWindow? = null
    private var activeBinding: PasteBinding? = null
    private var pendingShow: PasteShowRequest? = null
    private var shownPopupBounds: Rect? = null
    private var layoutWebViewRef: WeakReference<WebView>? = null
    private var layoutListener: View.OnLayoutChangeListener? = null

    @Volatile
    private var dismissScript: ScriptHandler? = null

    private data class PasteBinding(
        val generation: Long,
        val token: String,
        val activity: MainActivity,
        val webView: WebView,
    )

    private class PasteShowRequest(
        val generation: Long,
        val activity: MainActivity,
        val webView: WebView,
        val anchorX: Double,
        val anchorY: Double,
        val anchorWidth: Double,
        val anchorHeight: Double,
    ) : Runnable {
        override fun run() {
            KeelPasteMenu.runShowRequest(this)
        }
    }

    /** Called from MainActivity.onCreate before the WebView/page can run. */
    @JvmStatic
    fun attach(activity: MainActivity) {
        dismiss()
        removeLayoutListener()
        activityRef = WeakReference(activity)
    }

    @JvmStatic
    fun detach(activity: MainActivity) {
        if (activityRef?.get() !== activity) return
        dismiss()
        removeLayoutListener()
        activityRef = null
        webViewRef = null
        try {
            dismissScript?.remove()
        } catch (_: Throwable) {
            // The previous WebView is gone with its Activity.
        }
        dismissScript = null
    }

    /** Registers the interface before wry loads the page; re-run per WebView. */
    @JvmStatic
    fun install(webView: WebView) {
        dismiss()
        removeLayoutListener()
        webViewRef = WeakReference(webView)
        try {
            webView.addJavascriptInterface(this, BRIDGE_NAME)
        } catch (_: Throwable) {
            // A WebView that cannot expose the bridge keeps the field usable.
        }
        try {
            dismissScript?.remove()
        } catch (_: Throwable) {
            // The previous WebView is gone with its Activity.
        }
        dismissScript = null
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            try {
                dismissScript =
                    WebViewCompat.addDocumentStartJavaScript(
                        webView,
                        PASTE_DISMISS_SHIM,
                        setOf("*"),
                    )
            } catch (_: Throwable) {
                // The best-effort evaluation below may still cover an already-loaded document.
            }
        }
        // During onWebViewCreate this targets about:blank; real page loads rely
        // on the document-start registration above. The evaluation still helps
        // when install runs against a document that is already loaded.
        try {
            webView.evaluateJavascript(PASTE_DISMISS_SHIM, null)
        } catch (_: Throwable) {
            // A WebView that cannot evaluate simply lacks the close shim.
        }
        val listener =
            View.OnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
                if (left != oldLeft || top != oldTop || right != oldRight || bottom != oldBottom) {
                    onPasteWebViewLayoutChanged(webView)
                }
            }
        try {
            webView.addOnLayoutChangeListener(listener)
            layoutWebViewRef = WeakReference(webView)
            layoutListener = listener
        } catch (_: Throwable) {
            // Layout changes still dismiss through MainActivity configuration hooks.
        }
    }

    /** Hides any visible callout; safe to call from any lifecycle hook. */
    @JvmStatic
    fun dismiss() {
        val dismissGeneration = presentationGeneration.incrementAndGet()
        val pending = synchronized(stateLock) {
            val previous = pendingShow
            pendingShow = null
            previous
        }
        pending?.let { mainHandler.removeCallbacks(it) }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            dismissPopup()
        } else {
            mainHandler.post {
                if (presentationGeneration.get() == dismissGeneration) {
                    dismissPopup()
                }
            }
        }
    }

    /**
     * Called from JavaScript on the WebView's JavaBridge thread with the
     * caret box in viewport CSS pixels. UI work runs on the main thread; each
     * call gets a fresh generation so a newer request or a dismiss invalidates
     * earlier pending work.
     */
    @JavascriptInterface
    fun present(
        x: Double,
        y: Double,
        width: Double,
        height: Double,
        sourceX: Double,
        sourceY: Double,
    ) {
        val values = doubleArrayOf(x, y, width, height, sourceX, sourceY)
        if (values.any { !it.isFinite() }) return
        val activity = activityRef?.get() ?: return
        val webView = webViewRef?.get() ?: return
        var previous: PasteShowRequest? = null
        val request: PasteShowRequest
        synchronized(stateLock) {
            val generation = presentationGeneration.incrementAndGet()
            previous = pendingShow
            request = PasteShowRequest(
                generation = generation,
                activity = activity,
                webView = webView,
                anchorX = x,
                anchorY = y,
                anchorWidth = width,
                anchorHeight = height,
            )
            pendingShow = request
        }
        previous?.let { mainHandler.removeCallbacks(it) }
        mainHandler.post(request)
    }

    /** Focus/navigation shim entry point. Never changes the existing present API. */
    @JavascriptInterface
    fun dismissFromPage() {
        dismiss()
    }

    private fun runShowRequest(request: PasteShowRequest) {
        synchronized(stateLock) {
            if (pendingShow === request) pendingShow = null
        }
        if (presentationGeneration.get() != request.generation) return
        val activity = activityRef?.get()
        val webView = webViewRef?.get()
        if (activity !== request.activity || webView !== request.webView) return
        if (activity.isFinishing || activity.isDestroyed) return
        // A newer request already invalidated the previous binding, so hide it
        // before binding the new target.
        dismissPopup()
        showOnMain(request)
    }

    private fun showOnMain(request: PasteShowRequest) {
        val activity = request.activity
        val webView = request.webView
        if (presentationGeneration.get() != request.generation) return
        if (activityRef?.get() !== activity || webViewRef?.get() !== webView) return
        if (activity.isFinishing || activity.isDestroyed) return
        if (webView.windowToken == null) return
        if (!clipboardHasText(activity)) return
        val bindingToken = "keel-paste-" + bindingCounter.incrementAndGet()
        try {
            webView.evaluateJavascript(pasteBindScript(bindingToken)) { value ->
                val bound = value?.trim()?.trim('"') == "true"
                if (!bound) {
                    clearPageTarget(webView, bindingToken)
                    return@evaluateJavascript
                }
                val stillCurrent =
                    presentationGeneration.get() == request.generation &&
                        activityRef?.get() === activity &&
                        webViewRef?.get() === webView &&
                        !activity.isFinishing &&
                        !activity.isDestroyed &&
                        webView.windowToken != null &&
                        clipboardHasText(activity)
                if (!stillCurrent) {
                    clearPageTarget(webView, bindingToken)
                    return@evaluateJavascript
                }
                showBoundPopupOnMain(request, bindingToken)
            }
        } catch (_: Throwable) {
            clearPageTarget(webView, bindingToken)
            // A WebView that cannot evaluate leaves the field untouched.
        }
    }

    private fun showBoundPopupOnMain(
        request: PasteShowRequest,
        bindingToken: String,
    ) {
        val activity = request.activity
        val webView = request.webView
        if (presentationGeneration.get() != request.generation) {
            clearPageTarget(webView, bindingToken)
            return
        }
        if (activityRef?.get() !== activity || webViewRef?.get() !== webView) {
            clearPageTarget(webView, bindingToken)
            return
        }
        if (activity.isFinishing || activity.isDestroyed) {
            clearPageTarget(webView, bindingToken)
            return
        }
        if (webView.windowToken == null) {
            clearPageTarget(webView, bindingToken)
            return
        }
        val available = availablePasteBounds(webView)
        if (available == null) {
            clearPageTarget(webView, bindingToken)
            return
        }
        val density = activity.resources.displayMetrics.density
        val dark =
            KeelSystemBars.currentDarkSurface(
                uiMode = activity.resources.configuration.uiMode,
                appearanceEnabled =
                    activity.resources.getBoolean(R.bool.keel_appearance_enabled),
            )
        val binding = PasteBinding(
            generation = request.generation,
            token = bindingToken,
            activity = activity,
            webView = webView,
        )
        val content = buildMenuView(activity, dark) {
            pasteOnMain(binding)
        }
        val unspecified =
            View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
        content.measure(unspecified, unspecified)
        val popupWidth = content.measuredWidth
        val popupHeight = content.measuredHeight
        if (popupWidth <= 0 || popupHeight <= 0) {
            clearPageTarget(webView, bindingToken)
            return
        }
        val webLocation = IntArray(2)
        webView.getLocationOnScreen(webLocation)
        val placement =
            placePasteMenuNearCaret(
                anchorX = request.anchorX,
                anchorY = request.anchorY,
                anchorWidth = request.anchorWidth,
                anchorHeight = request.anchorHeight,
                density = density,
                webViewLeft = webLocation[0] + webView.paddingLeft,
                webViewTop = webLocation[1] + webView.paddingTop,
                popupWidth = popupWidth,
                popupHeight = popupHeight,
                available = available,
                marginPx = dp(activity, 8f),
                gapPx = dp(activity, 4f),
            )
        if (placement == null) {
            clearPageTarget(webView, bindingToken)
            return
        }
        val rootLocation = IntArray(2)
        webView.rootView.getLocationOnScreen(rootLocation)
        val window =
            PopupWindow(
                content,
                popupWidth,
                popupHeight,
                false,
            )
        window.isOutsideTouchable = true
        window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
        window.elevation = dp(activity, 8f).toFloat()
        window.setOnDismissListener {
            if (popup === window) {
                popup = null
                shownPopupBounds = null
                val dismissedBinding = activeBinding
                activeBinding = null
                if (dismissedBinding != null) {
                    clearPageTarget(dismissedBinding.webView, dismissedBinding.token)
                }
            }
        }
        try {
            window.showAtLocation(
                webView,
                Gravity.NO_GRAVITY,
                placement.x - rootLocation[0],
                placement.y - rootLocation[1],
            )
            popup = window
            activeBinding = binding
            shownPopupBounds =
                Rect(
                    placement.x,
                    placement.y,
                    placement.x + popupWidth,
                    placement.y + popupHeight,
                )
        } catch (_: Throwable) {
            if (popup === window) popup = null
            if (activeBinding === binding) activeBinding = null
            shownPopupBounds = null
            clearPageTarget(webView, bindingToken)
            // A detached window or invalid coordinates leave the field usable.
        }
    }

    private fun onPasteWebViewLayoutChanged(webView: WebView) {
        if (popup == null) return
        if (webViewRef?.get() !== webView) return
        val shown = shownPopupBounds
        val available = availablePasteBounds(webView)
        if (shown == null || available == null ||
            shown.left < available.left || shown.right > available.right ||
            shown.top < available.top || shown.bottom > available.bottom
        ) {
            dismiss()
        }
    }

    private fun removeLayoutListener() {
        val listener = layoutListener
        val webView = layoutWebViewRef?.get()
        layoutListener = null
        layoutWebViewRef = null
        if (listener != null && webView != null) {
            try {
                webView.removeOnLayoutChangeListener(listener)
            } catch (_: Throwable) {
                // The previous WebView is gone with its Activity.
            }
        }
    }

    private fun clearPageTarget(webView: WebView, bindingToken: String) {
        try {
            webView.evaluateJavascript(pasteClearBindingScript(bindingToken), null)
        } catch (_: Throwable) {
            // Best effort; a WebView that cannot evaluate has no usable binding.
        }
    }

    private fun availablePasteBounds(webView: WebView): PasteMenuBounds? {
        val root = webView.rootView
        if (root.width <= 0 || root.height <= 0) return null
        val rootLocation = IntArray(2)
        root.getLocationOnScreen(rootLocation)
        val rootLeft = rootLocation[0]
        val rootTop = rootLocation[1]
        val rootRight = rootLeft + root.width
        val rootBottom = rootTop + root.height
        val insets = try {
            ViewCompat.getRootWindowInsets(webView)
        } catch (_: Throwable) {
            null
        }
        if (insets != null) {
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
            val gestures =
                insets.getInsets(WindowInsetsCompat.Type.mandatorySystemGestures())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val bounds =
                PasteMenuBounds(
                    left = rootLeft + maxOf(maxOf(bars.left, cutout.left), maxOf(gestures.left, ime.left)),
                    top = rootTop + maxOf(maxOf(bars.top, cutout.top), maxOf(gestures.top, ime.top)),
                    right = rootRight - maxOf(maxOf(bars.right, cutout.right), maxOf(gestures.right, ime.right)),
                    bottom = rootBottom - maxOf(maxOf(bars.bottom, cutout.bottom), maxOf(gestures.bottom, ime.bottom)),
                )
            if (bounds.right > bounds.left && bounds.bottom > bounds.top) return bounds
        }
        val visible = Rect()
        return try {
            webView.getWindowVisibleDisplayFrame(visible)
            if (visible.right > visible.left && visible.bottom > visible.top) {
                PasteMenuBounds(
                    left = visible.left,
                    top = visible.top,
                    right = visible.right,
                    bottom = visible.bottom,
                )
            } else {
                null
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun buildMenuView(
        activity: Activity,
        dark: Boolean,
        onPaste: () -> Unit,
    ): View {
        val surface = if (dark) DARK_SURFACE else LIGHT_SURFACE
        val textColor = if (dark) DARK_TEXT else LIGHT_TEXT
        val stroke = if (dark) DARK_STROKE else LIGHT_STROKE
        val rippleColor = if (dark) DARK_RIPPLE else LIGHT_RIPPLE
        val shape =
            GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                setColor(surface)
                cornerRadius = dp(activity, 16f).toFloat()
                setStroke(dp(activity, 1f), stroke)
            }
        val backgroundDrawable =
            RippleDrawable(
                ColorStateList.valueOf(rippleColor),
                shape,
                null,
            )
        val labelText = activity.getString(R.string.KEEL_PASTE_MENU_ACTION)
        val container =
            LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(
                    dp(activity, 14f),
                    dp(activity, 8f),
                    dp(activity, 14f),
                    dp(activity, 8f),
                )
                minimumHeight = dp(activity, 40f)
                setBackground(backgroundDrawable)
                isClickable = true
                contentDescription = labelText
                setOnClickListener { onPaste() }
            }
        val icon =
            ImageView(activity).apply {
                layoutParams =
                    LinearLayout.LayoutParams(
                        dp(activity, 18f),
                        dp(activity, 18f),
                    )
                setImageResource(R.drawable.keel_ic_paste)
                imageTintList = ColorStateList.valueOf(textColor)
                importantForAccessibility =
                    View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }
        val label =
            TextView(activity).apply {
                val params =
                    LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                    )
                params.marginStart = dp(activity, 6f)
                layoutParams = params
                text = labelText
                setTextColor(textColor)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
                includeFontPadding = false
                maxLines = 1
            }
        container.addView(icon)
        container.addView(label)
        return container
    }

    private fun pasteOnMain(binding: PasteBinding) {
        if (presentationGeneration.get() != binding.generation) return
        if (activeBinding !== binding) return
        val activity = binding.activity
        val webView = binding.webView
        if (activity.isFinishing || activity.isDestroyed) return
        if (activityRef?.get() !== activity || webViewRef?.get() !== webView) return
        dismissPopup(clearPageBinding = false)
        val text = KeelPlatform.readClipboardText(activity)
        if (text.isNullOrEmpty()) {
            clearPageTarget(webView, binding.token)
            return
        }
        if (presentationGeneration.get() != binding.generation) {
            clearPageTarget(webView, binding.token)
            return
        }
        try {
            webView.evaluateJavascript(pasteInsertScript(text, binding.token), null)
        } catch (_: Throwable) {
            clearPageTarget(webView, binding.token)
            // A WebView that cannot evaluate leaves the field untouched.
        }
    }

    private fun clipboardHasText(context: Context): Boolean {
        return try {
            val manager =
                context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    ?: return false
            if (!manager.hasPrimaryClip()) return false
            val description = manager.primaryClipDescription ?: return false
            description.hasMimeType(ClipDescription.MIMETYPE_TEXT_PLAIN) ||
                description.hasMimeType(ClipDescription.MIMETYPE_TEXT_HTML) ||
                description.hasMimeType(ClipDescription.MIMETYPE_TEXT_URILIST)
        } catch (_: Throwable) {
            false
        }
    }

    private fun dismissPopup(clearPageBinding: Boolean = true) {
        val current = popup
        val binding = activeBinding
        popup = null
        activeBinding = null
        shownPopupBounds = null
        if (clearPageBinding && binding != null) {
            clearPageTarget(binding.webView, binding.token)
        }
        if (current != null) {
            try {
                if (current.isShowing) current.dismiss()
            } catch (_: Throwable) {
                // The window may already be gone with the Activity.
            }
        }
    }

    private fun dp(context: Context, value: Float): Int =
        (value * context.resources.displayMetrics.density).roundToInt()
}
