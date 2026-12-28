package com.huaxia.keel

import android.app.Activity
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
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
import java.lang.ref.WeakReference
import kotlin.math.roundToInt

internal data class PasteMenuPoint(val x: Int, val y: Int)

/**
 * Places the paste callout just below the caret. Anchor values are viewport
 * CSS pixels; density and the WebView's screen origin convert them to screen
 * pixels. The callout is centered on the caret and clamped to the screen.
 */
internal fun placePasteMenuBelowCaret(
    anchorX: Double,
    anchorY: Double,
    anchorWidth: Double,
    anchorHeight: Double,
    density: Float,
    webViewLeft: Int,
    webViewTop: Int,
    popupWidth: Int,
    popupHeight: Int,
    screenWidth: Int,
    screenHeight: Int,
    marginPx: Int,
    gapPx: Int,
): PasteMenuPoint? {
    if (!anchorX.isFinite() || !anchorY.isFinite() ||
        !anchorWidth.isFinite() || !anchorHeight.isFinite()
    ) {
        return null
    }
    if (!density.isFinite() || density <= 0f) return null
    if (anchorWidth <= 0.0 || anchorHeight <= 0.0) return null
    if (popupWidth <= 0 || popupHeight <= 0) return null
    val centerX = webViewLeft + (anchorX + anchorWidth / 2.0) * density
    val below = webViewTop + (anchorY + anchorHeight) * density + gapPx
    val margin = maxOf(0, marginPx)
    val maxX = maxOf(margin, screenWidth - popupWidth - margin)
    val maxY = maxOf(margin, screenHeight - popupHeight - margin)
    val x = (centerX - popupWidth / 2.0).roundToInt().coerceIn(margin, maxX)
    val y = below.roundToInt().coerceIn(margin, maxY)
    return PasteMenuPoint(x, y)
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

internal fun pasteInsertScript(text: String): String =
    "(function(){var e=document.activeElement;" +
        "if(!e||(e.tagName!=='INPUT'&&e.tagName!=='TEXTAREA'))return false;" +
        "return document.execCommand('insertText',false," +
        jsonQuoteForScript(text) +
        ");})()"

/**
 * Native Paste callout for focused editable fields on Android (New chat
 * address field). The shared UI posts the caret box to
 * `window.keelPasteMenu.present(...)`; the shell shows a small rounded
 * callout below the caret and, on tap, reads the clipboard and inserts the
 * text into the still-focused WebView element through a normal input event.
 * Clipboard contents are read only after the user taps Paste.
 */
object KeelPasteMenu {
    private const val BRIDGE_NAME = "keelPasteMenu"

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

    @Volatile
    private var activityRef: WeakReference<MainActivity>? = null

    @Volatile
    private var webViewRef: WeakReference<WebView>? = null

    private var popup: PopupWindow? = null

    /** Called from MainActivity.onCreate before the WebView/page can run. */
    @JvmStatic
    fun attach(activity: MainActivity) {
        activityRef = WeakReference(activity)
    }

    @JvmStatic
    fun detach(activity: MainActivity) {
        if (activityRef?.get() !== activity) return
        activityRef = null
        webViewRef = null
        dismiss()
    }

    /** Registers the interface before wry loads the page; re-run per WebView. */
    @JvmStatic
    fun install(webView: WebView) {
        webViewRef = WeakReference(webView)
        dismiss()
        try {
            webView.addJavascriptInterface(this, BRIDGE_NAME)
        } catch (_: Throwable) {
            // A WebView that cannot expose the bridge keeps the field usable.
        }
    }

    /** Hides any visible callout; safe to call from any lifecycle hook. */
    @JvmStatic
    fun dismiss() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            dismissPopup()
        } else {
            mainHandler.post { dismissPopup() }
        }
    }

    /**
     * Called from JavaScript on the WebView's JavaBridge thread with the
     * caret box in viewport CSS pixels. UI work runs on the main thread.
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
        mainHandler.post { showOnMain(x, y, width, height) }
    }

    private fun showOnMain(
        anchorX: Double,
        anchorY: Double,
        anchorWidth: Double,
        anchorHeight: Double,
    ) {
        val activity = activityRef?.get() ?: return
        val webView = webViewRef?.get() ?: return
        if (activity.isFinishing || activity.isDestroyed) return
        if (webView.windowToken == null) return
        if (!clipboardHasText(activity)) return
        dismissPopup()
        val density = activity.resources.displayMetrics.density
        val dark =
            KeelSystemBars.currentDarkSurface(
                uiMode = activity.resources.configuration.uiMode,
                appearanceEnabled =
                    activity.resources.getBoolean(R.bool.keel_appearance_enabled),
            )
        val content = buildMenuView(activity, dark) {
            pasteOnMain(activity, webView)
        }
        val unspecified =
            View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
        content.measure(unspecified, unspecified)
        val popupWidth = content.measuredWidth
        val popupHeight = content.measuredHeight
        if (popupWidth <= 0 || popupHeight <= 0) return
        val webLocation = IntArray(2)
        webView.getLocationOnScreen(webLocation)
        val metrics = activity.resources.displayMetrics
        val placement =
            placePasteMenuBelowCaret(
                anchorX = anchorX,
                anchorY = anchorY,
                anchorWidth = anchorWidth,
                anchorHeight = anchorHeight,
                density = density,
                webViewLeft = webLocation[0] + webView.paddingLeft,
                webViewTop = webLocation[1] + webView.paddingTop,
                popupWidth = popupWidth,
                popupHeight = popupHeight,
                screenWidth = metrics.widthPixels,
                screenHeight = metrics.heightPixels,
                marginPx = dp(activity, 8f),
                gapPx = dp(activity, 4f),
            ) ?: return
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
        window.setOnDismissListener { if (popup === window) popup = null }
        try {
            window.showAtLocation(
                webView,
                Gravity.NO_GRAVITY,
                placement.x - rootLocation[0],
                placement.y - rootLocation[1],
            )
            popup = window
        } catch (_: Throwable) {
            // A detached window or invalid coordinates leave the field usable.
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

    private fun pasteOnMain(activity: Activity, webView: WebView) {
        dismissPopup()
        if (activity.isFinishing || activity.isDestroyed) return
        val text = KeelPlatform.readClipboardText(activity)
        if (text.isNullOrEmpty()) return
        try {
            webView.evaluateJavascript(pasteInsertScript(text), null)
        } catch (_: Throwable) {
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

    private fun dismissPopup() {
        val current = popup ?: return
        popup = null
        try {
            if (current.isShowing) current.dismiss()
        } catch (_: Throwable) {
            // The window may already be gone with the Activity.
        }
    }

    private fun dp(context: Context, value: Float): Int =
        (value * context.resources.displayMetrics.density).roundToInt()
}
