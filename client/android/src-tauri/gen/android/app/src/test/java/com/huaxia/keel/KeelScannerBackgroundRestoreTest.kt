package com.huaxia.keel

import android.content.res.Configuration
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

    @Test
    fun themeColorWebViewBackgroundGoesTransparentForScanAndRestoresThemeColor() {
        val navy = 0xFF0B1220.toInt()
        val lightBackground = 0xFFF4F8F7.toInt()
        val themeColors = listOf(
            webViewInitialBackgroundArgb(
                requestedDark = null,
                uiMode = Configuration.UI_MODE_NIGHT_NO,
                appearanceEnabled = true,
                keelNavy = navy,
                keelLightBackground = lightBackground,
            ),
            webViewInitialBackgroundArgb(
                requestedDark = null,
                uiMode = Configuration.UI_MODE_NIGHT_YES,
                appearanceEnabled = true,
                keelNavy = navy,
                keelLightBackground = lightBackground,
            ),
        )
        for (original in themeColors) {
            assertNotEquals(
                "scanning must make the theme-coloured WebView transparent",
                original,
                SCAN_WEBVIEW_BACKGROUND_ARGB,
            )
            val restore = planWebViewBackgroundRestore(
                originalPresent = true,
                originalColorArgb = original,
            )
            assertEquals(WebViewBackgroundRestore.Color(original), restore)
        }
    }
}
