package com.huaxia.keel

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure state behind KeelPlatform.setSecure: the remembered request changes
 * only after a confirmed window apply, so a failed begin can be rolled back
 * by Rust and a recreated Activity never replays a stale request.
 */
class SecureFlagStateTest {
    @Test
    fun successfulApplyUpdatesRememberedState() {
        val state = SecureFlagState()
        assertFalse(state.isRequested)

        assertTrue(state.commit(true) { true })
        assertTrue(state.isRequested)

        assertTrue(state.commit(false) { true })
        assertFalse(state.isRequested)
    }

    @Test
    fun failedApplyKeepsPreviousState() {
        val state = SecureFlagState()
        assertTrue(state.commit(true) { true })

        assertFalse(state.commit(false) { false })
        assertTrue("failed clear must not forget the secure request", state.isRequested)

        assertTrue(state.commit(false) { true })
        assertFalse(state.commit(true) { false })
        assertFalse("failed set must not claim secure is requested", state.isRequested)
    }

    @Test
    fun throwingApplyIsTreatedAsFailure() {
        val state = SecureFlagState()
        assertTrue(state.commit(true) { true })

        assertFalse(
            state.commit(false) {
                throw IllegalStateException("window gone")
            },
        )
        assertTrue(state.isRequested)
    }

    @Test
    fun resetClearsRememberedRequest() {
        val state = SecureFlagState()
        assertTrue(state.commit(true) { true })
        state.resetForTest()
        assertFalse(state.isRequested)
    }
}
