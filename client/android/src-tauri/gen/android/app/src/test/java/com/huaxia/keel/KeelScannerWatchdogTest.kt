package com.huaxia.keel

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelScannerWatchdogTest {
    @Test
    fun aLiveSessionWithoutFramesIsReported() {
        assertTrue(shouldReportNoFrames(running = true, halted = false, frameSeen = false))
    }

    @Test
    fun aSessionThatSawAFrameIsNeverReported() {
        assertFalse(shouldReportNoFrames(running = true, halted = false, frameSeen = true))
    }

    @Test
    fun stoppedOrHaltedSessionsAreNeverReported() {
        assertFalse(shouldReportNoFrames(running = false, halted = false, frameSeen = false))
        assertFalse(shouldReportNoFrames(running = true, halted = true, frameSeen = false))
    }
}
