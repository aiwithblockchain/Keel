package com.huaxia.keel

import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * Forwards shell diagnostics from the shared UI's console into logcat under the
 * Rust log tag ("Keel"), so `adb logcat -s Keel` shows both sides in order.
 *
 * Only a single string starting with `[keel]` is accepted and long lines are
 * truncated: addresses, message content and error objects never reach the log.
 * The page can call this with anything; everything that is not a prefixed
 * string is dropped.
 */
object KeelConsole {
  private const val TAG = "Keel"
  private const val PREFIX = "[keel]"
  private const val BRIDGE_NAME = "keelConsole"
  private const val MAX_LINE_BYTES = 256

  /** Handle of the document-start shim; the next WebView replaces it. */
  @Volatile
  private var script: ScriptHandler? = null

  /**
   * Called from `onWebViewCreate`, before wry loads the page: the interface has
   * to exist before the first document runs, and a recreated Activity brings a
   * new WebView that re-registers here. The shim is added at document start so
   * every document (including reloads) is wrapped before page scripts run; the
   * immediate evaluate covers the document already in the old instance.
   */
  @JvmStatic
  fun install(webView: WebView) {
    try {
      webView.addJavascriptInterface(this, BRIDGE_NAME)
    } catch (_: Throwable) {
      return
    }
    try {
      script?.remove()
    } catch (_: Throwable) {
      // The previous WebView is gone with its Activity.
    }
    script = null
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
      try {
        script = WebViewCompat.addDocumentStartJavaScript(webView, SHIM, setOf("*"))
      } catch (_: Throwable) {
        // The push below still covers the current document.
      }
    }
    try {
      webView.evaluateJavascript(SHIM, null)
    } catch (_: Throwable) {
      // A WebView that cannot evaluate simply has no console forwarding.
    }
  }

  /** The only member exposed to JavaScript; non-prefixed input is discarded. */
  @JavascriptInterface
  fun write(line: String?) {
    try {
      val text = line ?: return
      if (!text.startsWith(PREFIX)) return
      // Control characters first: a newline would forge a second logcat line.
      val cleaned = text.filter { !it.isISOControl() }
      Log.w(TAG, truncateUtf8(cleaned, MAX_LINE_BYTES))
    } catch (_: Throwable) {
      // Diagnostics must never break the page.
    }
  }

  /**
   * Keeps at most [maxBytes] UTF-8 bytes without splitting a code point: the
   * result always ends on a character boundary (identical to the iOS side's
   * byte-based limit).
   */
  private fun truncateUtf8(text: String, maxBytes: Int): String {
    var used = 0
    var index = 0
    while (index < text.length) {
      val codePoint = text.codePointAt(index)
      val size = when {
        codePoint <= 0x7F -> 1
        codePoint <= 0x7FF -> 2
        codePoint <= 0xFFFF -> 3
        else -> 4
      }
      if (used + size > maxBytes) break
      used += size
      index += Character.charCount(codePoint)
    }
    return if (index == text.length) text else text.substring(0, index)
  }

  /**
   * Wraps `console.log/info/warn/error` once per document. A missing method is
   * left untouched, the original call always runs, and only a
   * `[keel]`-prefixed string first argument is mirrored.
   */
  private val SHIM: String =
    "(function(){" +
      "if(window.__keelConsoleWired){return;}" +
      "var bridge=window." + BRIDGE_NAME + ";" +
      "if(!bridge||typeof bridge.write!=='function'){return;}" +
      "function wrap(original){" +
      "if(typeof original!=='function'){return original;}" +
      "return function(){" +
      "try{var first=arguments.length>0?arguments[0]:null;" +
      "if(typeof first==='string'&&first.indexOf('" + PREFIX + "')===0){" +
      "bridge.write(first);}}catch(e){}" +
      "return original.apply(console,arguments);};}" +
      "console.log=wrap(console.log);" +
      "console.info=wrap(console.info);" +
      "console.warn=wrap(console.warn);" +
      "console.error=wrap(console.error);" +
      "window.__keelConsoleWired=true;" +
      "})();"
}
