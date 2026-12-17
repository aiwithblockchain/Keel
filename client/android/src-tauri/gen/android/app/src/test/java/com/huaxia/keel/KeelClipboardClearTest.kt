package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * EXP-07 conditional clipboard clear: the pure decision behind
 * `KeelPlatform.attemptClipboardClear`. Pins the background-transition race
 * (focus flag still true while the system already hides `primaryClip`), the
 * focus-return retry, never clearing text the user copied since, and the
 * no-infinite-pending rule for empty reads.
 */
class KeelClipboardClearTest {
    private val secret = "abandon ability able about above absent absorb abstract absurd abuse access accident"
    private val mark = clipboardTextHash(secret)

    private fun step(
        expectedHash: String = mark,
        pending: String? = null,
        foreground: Boolean = true,
        focused: Boolean = true,
        dropWhenUnreadable: Boolean = false,
        clipText: String? = secret,
    ): ClipboardClearStep =
        decideClipboardClear(
            expectedHash = expectedHash,
            pending = pending,
            foreground = foreground,
            focused = focused,
            dropWhenUnreadable = dropWhenUnreadable,
            clipText = clipText,
            hash = ::clipboardTextHash,
        )

    /** T1 / Done while foreground and focused: matching text clears immediately. */
    @Test
    fun foregroundMatchClearsAndDropsPending() {
        val result = step()
        assertTrue("the marked secret must be cleared", result.clear)
        assertNull("nothing stays pending after a clear", result.pending)
    }

    /** T3: a clipboard the user changed since is never cleared. */
    @Test
    fun differentUserTextIsNeverCleared() {
        val result = step(pending = mark, clipText = "keel-user-other-clipboard-1")
        assertFalse("other text must never be cleared", result.clear)
        assertNull("a mismatch drops the pending hash", result.pending)
    }

    /** Unfocused/backgrounded calls only register the mark; they never read or clear. */
    @Test
    fun unfocusedOrBackgroundedRegistersPending() {
        val unfocused = step(focused = false, clipText = null)
        assertFalse(unfocused.clear)
        assertEquals(mark, unfocused.pending)

        val backgrounded = step(foreground = false, clipText = null)
        assertFalse(backgrounded.clear)
        assertEquals(mark, backgrounded.pending)

        // A resume/focus retry that still lacks focus must not drop it early.
        val retryStillUnfocused =
            step(pending = mark, focused = false, dropWhenUnreadable = true, clipText = null)
        assertFalse(retryStillUnfocused.clear)
        assertEquals(mark, retryStillUnfocused.pending)
        val retryStillBackground =
            step(pending = mark, foreground = false, dropWhenUnreadable = true, clipText = null)
        assertFalse(retryStillBackground.clear)
        assertEquals(mark, retryStillBackground.pending)
    }

    /**
     * The 0.3.2 flaky T2 race, reproduced deterministically at the decision
     * layer: during the background transition `hasWindowFocus` still reads
     * true while the hidden `primaryClip` yields null. The hash must be
     * remembered, and the focus-return retry must then clear the secret.
     */
    @Test
    fun focusedButHiddenClipRegistersPendingForTheFocusRetry() {
        val transition = step(pending = null, dropWhenUnreadable = false, clipText = null)
        assertFalse("a hidden clip cannot be cleared now", transition.clear)
        assertEquals("the hash must survive the transition", mark, transition.pending)

        val returned =
            step(
                pending = transition.pending,
                dropWhenUnreadable = true,
                clipText = secret,
            )
        assertTrue("the focus retry clears the still-marked secret", returned.clear)
        assertNull(returned.pending)
    }

    /** An empty clip (itemCount 0 / "" / null) behaves like the hidden read. */
    @Test
    fun emptyClipReadsRegisterPendingOnTheFirstAttempt() {
        val nullClip = step(clipText = null)
        assertEquals(mark, nullClip.pending)
        val emptyText = step(clipText = "")
        assertEquals(mark, emptyText.pending)
    }

    /**
     * A focus retry that still reads empty drops the pending hash on the
     * first such read, so an empty/hidden clipboard can never pend forever.
     */
    @Test
    fun focusRetryStillEmptyDropsPendingWithoutRepending() {
        val dropped = step(pending = mark, dropWhenUnreadable = true, clipText = null)
        assertFalse(dropped.clear)
        assertNull("an empty retry drops the pending hash", dropped.pending)

        val again = step(pending = dropped.pending, dropWhenUnreadable = true, clipText = "")
        assertFalse(again.clear)
        assertNull("repeated empty retries stay empty", again.pending)
    }

    /** If the user copied other text while backgrounded, the retry never clears it. */
    @Test
    fun focusRetryWithOtherUserTextNeverClears() {
        val result =
            step(
                pending = mark,
                dropWhenUnreadable = true,
                clipText = "keel-user-other-clipboard-1",
            )
        assertFalse(result.clear)
        assertNull(result.pending)
    }

    /** The marker must match the Rust side's lowercase hex SHA-256. */
    @Test
    fun hashIsLowercaseHexSha256() {
        assertEquals(64, mark.length)
        assertTrue(mark.all { it in '0'..'9' || it in 'a'..'f' })
        assertEquals(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            clipboardTextHash("abc"),
        )
    }
}
