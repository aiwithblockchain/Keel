package com.huaxia.keel

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelScannerSessionSettleTest {
    /**
     * B2: bind completed after the session was halted. The camera it just
     * bound has no owner left, so settling must release it and answer failure.
     * This drives the same [settleLateBind] the bind path calls.
     */
    @Test
    fun aBindThatFinishedAfterAHaltReleasesTheCamera() {
        var releases = 0
        val kept = settleLateBind(halted = true) { releases++ }

        assertFalse("a halted session must not be kept", kept)
        assertTrue("the camera bound after the halt must be released", releases == 1)
    }

    @Test
    fun aLiveBindKeepsTheCamera() {
        var releases = 0
        val kept = settleLateBind(halted = false) { releases++ }

        assertTrue("a live session must be kept", kept)
        assertTrue("a live bind must not tear its camera down", releases == 0)
    }
}
