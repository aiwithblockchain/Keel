package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

/**
 * Scanner teardown background restore: the WebView background captured before
 * scanning must come back untouched. A null original stays null (the dark
 * windowBackground shows through) rather than being painted white, and a
 * ColorDrawable gets its original colour back.
 */
class KeelScannerBackgroundRestoreTest {
    private val white = 0xFFFFFFFF.toInt()

    @Test
    fun scanningMakesTheWebViewTransparent() {
        assertEquals(0x00000000, SCAN_WEBVIEW_BACKGROUND_ARGB)
        assertNotEquals("scanning must not paint an opaque backdrop", white, SCAN_WEBVIEW_BACKGROUND_ARGB)
    }

    @Test
    fun nullOriginalBackgroundIsClearedNotPaintedWhite() {
        val restore = planWebViewBackgroundRestore(
            originalPresent = false,
            originalColorArgb = null,
        )
        assertEquals(WebViewBackgroundRestore.Clear, restore)
        assertNotEquals(
            "a missing original background must never restore as white",
            WebViewBackgroundRestore.Color(white),
            restore,
        )
    }

    @Test
    fun colorDrawableOriginalRestoresItsColor() {
        val original = 0xFF123456.toInt()
        val restore = planWebViewBackgroundRestore(
            originalPresent = true,
            originalColorArgb = original,
        )
        assertEquals(WebViewBackgroundRestore.Color(original), restore)
    }

    @Test
    fun transparentColorDrawableOriginalStaysTransparent() {
        val restore = planWebViewBackgroundRestore(
            originalPresent = true,
            originalColorArgb = 0x00000000,
        )
        assertEquals(WebViewBackgroundRestore.Color(0x00000000), restore)
    }

    @Test
    fun whiteColorDrawableOriginalRestoresWhiteBecauseItWasWhite() {
        val restore = planWebViewBackgroundRestore(
            originalPresent = true,
            originalColorArgb = white,
        )
        assertEquals(WebViewBackgroundRestore.Color(white), restore)
    }

    @Test
    fun nonColorDrawableOriginalIsRestoredAsDrawable() {
        val restore = planWebViewBackgroundRestore(
            originalPresent = true,
            originalColorArgb = null,
        )
        assertEquals(WebViewBackgroundRestore.OriginalDrawable, restore)
    }
}
