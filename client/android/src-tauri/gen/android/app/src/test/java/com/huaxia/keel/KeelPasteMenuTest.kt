package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelPasteMenuTest {
    @Test
    fun placementSitsBelowTheCaretAndCentersHorizontally() {
        val placement =
            placePasteMenuNearCaret(
                anchorX = 16.0,
                anchorY = 100.0,
                anchorWidth = 2.0,
                anchorHeight = 23.2,
                density = 3f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 1080, 2400),
                marginPx = 24,
                gapPx = 12,
            )
        assertEquals(PasteMenuPlacement(24, 382, placedAbove = false), placement)
    }

    @Test
    fun placementOffsetsByWebViewOriginAndAccountsForDensity() {
        val placement =
            placePasteMenuNearCaret(
                anchorX = 100.0,
                anchorY = 50.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 2f,
                webViewLeft = 30,
                webViewTop = 90,
                popupWidth = 100,
                popupHeight = 40,
                available = PasteMenuBounds(40, 100, 840, 1700),
                marginPx = 16,
                gapPx = 8,
            )
        assertEquals(PasteMenuPlacement(182, 238, placedAbove = false), placement)
    }

    @Test
    fun placementClampsToHorizontalEdges() {
        val left =
            placePasteMenuNearCaret(
                anchorX = 0.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            )
        assertEquals(PasteMenuPlacement(10, 34, placedAbove = false), left)

        val right =
            placePasteMenuNearCaret(
                anchorX = 390.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            )
        assertEquals(PasteMenuPlacement(270, 34, placedAbove = false), right)
    }

    @Test
    fun placementFlipsAboveWhenBelowSpaceIsInsufficient() {
        val placement =
            placePasteMenuNearCaret(
                anchorX = 100.0,
                anchorY = 450.0,
                anchorWidth = 2.0,
                anchorHeight = 24.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                // Simulates the visible area remaining above an open IME/nav bar.
                available = PasteMenuBounds(0, 0, 400, 500),
                marginPx = 10,
                gapPx = 4,
            )
        assertEquals(PasteMenuPlacement(41, 406, placedAbove = true), placement)
    }

    @Test
    fun placementClampsInsideNonZeroVisibleBounds() {
        val topClamped =
            placePasteMenuNearCaret(
                anchorX = 100.0,
                anchorY = 0.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(40, 100, 440, 700),
                marginPx = 10,
                gapPx = 4,
            )
        assertEquals(PasteMenuPlacement(50, 110, placedAbove = false), topClamped)

        val bottomClamped =
            placePasteMenuNearCaret(
                anchorX = 100.0,
                anchorY = 700.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(40, 100, 440, 700),
                marginPx = 10,
                gapPx = 4,
            )
        assertEquals(PasteMenuPlacement(50, 650, placedAbove = true), bottomClamped)
    }

    @Test
    fun placementRejectsWhenNeitherSideHasRoom() {
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 100.0,
                anchorY = 300.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 500,
                available = PasteMenuBounds(0, 0, 400, 700),
                marginPx = 10,
                gapPx = 4,
            ),
        )
    }

    @Test
    fun placementRejectsMalformedAnchorsAndGeometry() {
        assertNull(
            placePasteMenuNearCaret(
                anchorX = Double.NaN,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = Double.POSITIVE_INFINITY,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 0.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = -2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 0.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 0f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 0,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 0,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = -1,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = -1,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 400, 800),
                marginPx = 10,
                gapPx = -1,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(400, 0, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 800, 400, 800),
                marginPx = 10,
                gapPx = 4,
            ),
        )
        assertNull(
            placePasteMenuNearCaret(
                anchorX = 10.0,
                anchorY = 10.0,
                anchorWidth = 2.0,
                anchorHeight = 20.0,
                density = 1f,
                webViewLeft = 0,
                webViewTop = 0,
                popupWidth = 120,
                popupHeight = 40,
                available = PasteMenuBounds(0, 0, 100, 40),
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
    fun pasteTargetPolicyRejectsSensitiveAndNonEditableFields() {
        assertFalse(
            isPasteTargetAllowed("INPUT", false, false, PASTE_PASSWORD_INPUT_TYPE, "off"),
        )
        assertFalse(isPasteTargetAllowed("TEXTAREA", true, false, null, "off"))
        assertFalse(isPasteTargetAllowed("TEXTAREA", false, true, null, "off"))
        assertFalse(
            isPasteTargetAllowed("INPUT", false, false, "text", "current-password"),
        )
        assertFalse(
            isPasteTargetAllowed("INPUT", false, false, "text", "new-password"),
        )
        assertFalse(
            isPasteTargetAllowed("INPUT", false, false, "text", "one-time-code"),
        )
        assertFalse(
            isPasteTargetAllowed(
                "INPUT",
                false,
                false,
                "text",
                "section-blue shipping cc-number",
            ),
        )
        assertFalse(
            isPasteTargetAllowed("INPUT", false, false, "text", "Current-Password"),
        )
        assertFalse(isPasteTargetAllowed("DIV", false, false, null, "off"))
        assertFalse(isPasteTargetAllowed("INPUT", false, false, "checkbox", "off"))
        assertTrue(isSensitiveAutocomplete("Current-Password"))
        assertTrue(isSensitiveAutocomplete("  New-Password  "))
        assertTrue(isSensitiveAutocomplete("ONE-TIME-CODE"))
        assertTrue(isSensitiveAutocomplete("shipping CC-number"))
        assertFalse(isSensitiveAutocomplete("off"))
        assertFalse(isSensitiveAutocomplete("email"))
    }

    @Test
    fun pasteTargetPolicyAllowsBoundEditableFields() {
        assertTrue(isPasteTargetAllowed("TEXTAREA", false, false, null, "off"))
        assertTrue(isPasteTargetAllowed("textarea", false, false, null, "off"))
        assertTrue(isPasteTargetAllowed("INPUT", false, false, null, "off"))
        assertTrue(isPasteTargetAllowed("Input", false, false, "TEXT", "off"))
        assertTrue(isPasteTargetAllowed("INPUT", false, false, "email", "email"))
        assertTrue(isPasteTargetAllowed("TEXTAREA", false, false, null, null))
        for (type in PASTE_TEXT_INPUT_TYPES) {
            assertTrue(isPasteTargetAllowed("INPUT", false, false, type, "off"))
        }

        assertTrue(pasteBindingMatches("token-1", "token-1"))
        assertFalse(pasteBindingMatches("token-2", "token-1"))
        assertFalse(pasteBindingMatches(null, "token-1"))
        assertFalse(pasteBindingMatches("token-1", null))
        assertFalse(pasteBindingMatches("", ""))
    }

    @Test
    fun pasteTargetPolicyAndGeneratedScriptsStayInSync() {
        val bind = pasteBindScript("token")
        val insert = pasteInsertScript("text", "token")
        for (script in listOf(bind, insert)) {
            assertTrue(script.contains("if(!e||!e.isConnected)return false;"))
            assertTrue(script.contains("if(tag!=='INPUT'&&tag!=='TEXTAREA')return false;"))
            assertTrue(script.contains("if(e.disabled||e.readOnly)return false;"))
            assertTrue(
                script.contains("if(type==='$PASTE_PASSWORD_INPUT_TYPE')return false;"),
            )
            assertTrue(script.contains(".toLowerCase()"))
            for (type in PASTE_TEXT_INPUT_TYPES) {
                assertTrue(script.contains("type==='$type'"))
            }
            for (token in PASTE_SENSITIVE_AUTOCOMPLETE_TOKENS) {
                assertFalse(
                    isPasteTargetAllowed("INPUT", false, false, "text", token),
                )
                assertFalse(
                    isPasteTargetAllowed("INPUT", false, false, "text", token.uppercase()),
                )
                assertTrue(script.contains("p==='$token'"))
            }
            assertFalse(
                isPasteTargetAllowed(
                    "INPUT",
                    false,
                    false,
                    "text",
                    "${PASTE_SENSITIVE_AUTOCOMPLETE_PREFIX}number",
                ),
            )
            assertTrue(
                script.contains(
                    "p.indexOf('$PASTE_SENSITIVE_AUTOCOMPLETE_PREFIX')===0",
                ),
            )
        }
        assertTrue(bind.indexOf("if(!allowed(e))return false;") < bind.indexOf("Object.defineProperty"))
        assertTrue(
            insert.indexOf("if(!allowed(e))return false;") <
                insert.indexOf("e.__keelPasteTarget!==expected"),
        )
        assertTrue(
            insert.indexOf("e.__keelPasteTarget!==expected") <
                insert.indexOf("delete e.__keelPasteTarget"),
        )
        assertTrue(
            insert.indexOf("window.__keelPasteGuard=null") <
                insert.indexOf("document.execCommand('insertText'"),
        )
    }

    @Test
    fun pasteScriptsBindAndValidateTheExactTargetBeforeInserting() {
        val token = "tok\"en/1"
        val text = "hello \"world\"\n</script>"
        val bind = pasteBindScript(token)
        assertTrue(bind.contains("document.activeElement"))
        assertTrue(bind.contains("tag!=='INPUT'&&tag!=='TEXTAREA'"))
        assertTrue(bind.contains("e.disabled||e.readOnly"))
        assertTrue(bind.contains("type==='password'"))
        assertTrue(bind.contains("current-password"))
        assertTrue(bind.contains("new-password"))
        assertTrue(bind.contains("one-time-code"))
        assertTrue(bind.contains("cc-"))
        assertTrue(bind.contains("Object.defineProperty"))
        assertTrue(bind.contains("__keelPasteTarget"))
        assertTrue(bind.contains("configurable:true"))
        assertTrue(bind.contains("enumerable:false"))
        assertTrue(bind.contains("__keelPasteGuard"))
        assertTrue(bind.contains("\"tok\\\"en/1\""))

        val insert = pasteInsertScript(text, token)
        assertTrue(insert.contains("document.activeElement"))
        assertTrue(insert.contains("tag!=='INPUT'&&tag!=='TEXTAREA'"))
        assertTrue(insert.contains("e.disabled||e.readOnly"))
        assertTrue(insert.contains("type==='password'"))
        assertTrue(insert.contains("current-password"))
        assertTrue(insert.contains("new-password"))
        assertTrue(insert.contains("one-time-code"))
        assertTrue(insert.contains("cc-"))
        assertTrue(insert.contains("e.__keelPasteTarget!==expected"))
        assertTrue(insert.contains("guard.token!==expected"))
        assertTrue(insert.contains("guard.el!==e"))
        assertTrue(insert.contains("window.__keelPasteGuard=null"))
        assertTrue(insert.contains("document.execCommand('insertText'"))
        assertTrue(insert.contains("\"hello \\\"world\\\"\\n</script>\""))
        assertTrue(insert.contains("\"tok\\\"en/1\""))
    }

    @Test
    fun pasteClearScriptOnlyClearsTheMatchingBinding() {
        val script = pasteClearBindingScript("tok\"en/1")
        assertTrue(script.contains("\"tok\\\"en/1\""))
        assertTrue(script.contains("if(g&&g.token===t)"))
        assertTrue(script.contains("delete g.el.__keelPasteTarget"))
        assertTrue(script.contains("window.__keelPasteGuard=null"))
        assertTrue(script.contains("if(e&&e.__keelPasteTarget===t)"))
        assertTrue(script.contains("return true;"))
    }

    @Test
    fun pasteDismissShimWiresFocusPointerAndNavigationEvents() {
        val script = pasteDismissScript()
        assertTrue(script.contains("dismissFromPage"))
        assertTrue(script.contains("document.addEventListener('focusout',function(){dismiss();},true);"))
        assertTrue(script.contains("document.addEventListener('focusin',function(){dismiss();},true);"))
        assertTrue(script.contains("pointerdown"))
        assertTrue(script.contains("if(b&&e.target!==b&&!b.contains(e.target))dismiss();"))
        assertTrue(script.contains("if(bound()&&document.visibilityState!=='visible')dismiss();"))
        assertTrue(script.contains("window.addEventListener('pagehide',function(){if(bound())dismiss();},true);"))
        assertTrue(script.contains("window.addEventListener('popstate',function(){if(bound())dismiss();},true);"))
        assertTrue(script.contains("window.addEventListener('hashchange',function(){if(bound())dismiss();},true);"))
        assertTrue(script.contains("__keelPasteGuardWired"))
    }
}
