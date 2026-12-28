package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelPasteMenuTest {
    @Test
    fun placementSitsBelowTheCaretAndCentersHorizontally() {
        val point =
            placePasteMenuBelowCaret(
                anchorX = 16.0,
                anchorY = 100.0,
                anchorWidth = 2.0,
                anchorHeight = 23.2,
                density = 3f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                screenWidth = 1080,
                screenHeight = 2400,
                marginPx = 24,
                gapPx = 12,
            )
        assertEquals(PasteMenuPoint(24, 382), point)
    }

    @Test
    fun placementOffsetsByWebViewOriginAndAccountsForDensity() {
        val point =
            placePasteMenuBelowCaret(
                anchorX = 100.0,
                anchorY = 50.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 2f,
                webViewLeft = 30,
                webViewTop = 90,
                popupWidth = 100,
                popupHeight = 40,
                screenWidth = 800,
                screenHeight = 1600,
                marginPx = 16,
                gapPx = 8,
            )
        assertEquals(PasteMenuPoint(182, 238), point)
    }

    @Test
    fun placementClampsToScreenEdges() {
        val left =
            placePasteMenuBelowCaret(
                anchorX = 0.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                screenWidth = 400,
                screenHeight = 800,
                marginPx = 10,
                gapPx = 4,
            )
        assertEquals(PasteMenuPoint(10, 34), left)

        val right =
            placePasteMenuBelowCaret(
                anchorX = 390.0,
                anchorY = 790.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                screenWidth = 400,
                screenHeight = 800,
                marginPx = 10,
                gapPx = 4,
            )
        assertEquals(PasteMenuPoint(270, 750), right)
    }

    @Test
    fun placementRejectsMalformedAnchors() {
        assertNull(
            placePasteMenuBelowCaret(
                anchorX = Double.NaN,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                screenWidth = 400,
                screenHeight = 800,
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuBelowCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 0.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                screenWidth = 400,
                screenHeight = 800,
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuBelowCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 0f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                screenWidth = 400,
                screenHeight = 800,
                marginPx = 10,
                gapPx = 4,
            ),
        )
    }

    @Test
    fun jsonQuotingEscapesQuotesLineBreaksAndScriptSeparators() {
        assertEquals(
            "\"a\\\"b\\\\c\\nd\\re\\t\\u0001\\u2028\\u2029\"",
            jsonQuoteForScript("a\"b\\c\nd\re\t\u0001\u2028\u2029"),
        )
        assertEquals("\"粘贴 Keel 地址\"", jsonQuoteForScript("粘贴 Keel 地址"))
    }

    @Test
    fun pasteScriptInsertsIntoTheFocusedEditableElement() {
        val script = pasteInsertScript("hello \"world\"\n</script>")
        assertTrue(script.contains("document.activeElement"))
        assertTrue(script.contains("e.tagName!=='INPUT'"))
        assertTrue(script.contains("e.tagName!=='TEXTAREA'"))
        assertTrue(script.contains("document.execCommand('insertText'"))
        assertTrue(script.contains("\"hello \\\"world\\\"\\n</script>\""))
    }
}
