package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelVoiceRouteAudibilityTest {
    @Test
    fun audibilityTrackerEmitsOnlyWhenValueChanges() {
        val tracker = AudibilityTracker()
        assertEquals(true, tracker.onSample(true))
        assertNull(tracker.onSample(true))
        assertEquals(false, tracker.onSample(false))
        assertNull(tracker.onSample(false))
        assertEquals(true, tracker.onSample(true))
        assertNull(tracker.onSample(true))
    }

    @Test
    fun newSessionEmitsCurrentValueEvenWhenChangedWhilePaused() {
        val tracker = AudibilityTracker()
        assertEquals(true, tracker.onSample(true))
        assertNull(tracker.onSample(true))
        tracker.stop()

        assertEquals(false, tracker.onSample(false))
        assertNull(tracker.onSample(false))
        tracker.stop()

        assertEquals(true, tracker.onSample(true))
        assertNull(tracker.onSample(true))
    }

    @Test
    fun newSessionEmitsSameValueOnceAfterStop() {
        val tracker = AudibilityTracker()
        assertEquals(true, tracker.onSample(true))
        tracker.stop()
        assertEquals(true, tracker.onSample(true))
        assertNull(tracker.onSample(true))
    }

    @Test
    fun dynamicMediaZeroEmitsMutedAndRestoreEmitsAudible() {
        val tracker = AudibilityTracker()
        assertEquals(true, tracker.onSample(true))
        assertNull(tracker.onSample(true))
        assertEquals(false, tracker.onSample(false))
        assertNull(tracker.onSample(false))
        assertNull(tracker.onSample(false))
        assertEquals(true, tracker.onSample(true))
        assertNull(tracker.onSample(true))
    }

    @Test
    fun audibilityPollerRunsOnlyForCurrentActiveGeneration() {
        val poller = AudibilityPoller(intervalMs = 500L)
        assertEquals(500L, poller.intervalMs)
        assertEquals(false, poller.isActive)
        val first = poller.start()
        assertEquals(true, poller.isActive)
        assertEquals(true, poller.shouldRun(first))

        val second = poller.start()
        assertEquals(false, poller.shouldRun(first))
        assertEquals(true, poller.shouldRun(second))

        poller.stop()
        assertEquals(false, poller.isActive)
        assertEquals(false, poller.shouldRun(second))

        val third = poller.start()
        assertEquals(false, poller.shouldRun(second))
        assertEquals(true, poller.shouldRun(third))
        poller.stop()
        assertEquals(false, poller.shouldRun(third))
    }

    @Test
    fun stoppedMonitorInvalidatesPendingTicks() {
        val poller = AudibilityPoller()
        val tracker = AudibilityTracker()
        val token = poller.start()
        assertEquals(true, tracker.onSample(true))
        assertEquals(false, tracker.onSample(false))
        poller.stop()
        tracker.stop()
        assertEquals(false, poller.shouldRun(token))
        // A new session always emits its current truth as the first sample.
        assertEquals(false, tracker.onSample(false))
        assertNull(tracker.onSample(false))
    }

    @Test
    fun suspendedFiresOncePerActiveSessionAndNeverOnExplicitRelease() {
        var sessionActive = true
        assertTrue(shouldEmitSuspended(wasActive = sessionActive, emitSuspended = true))
        sessionActive = false
        assertFalse(shouldEmitSuspended(wasActive = sessionActive, emitSuspended = true))
        assertFalse(shouldEmitSuspended(wasActive = false, emitSuspended = false))
        assertFalse(shouldEmitSuspended(wasActive = true, emitSuspended = false))
    }

    @Test
    fun mediaAudibilityRemainsIndependentOfUnsupportedRouteControl() {
        assertFalse(VOICE_ROUTE_SUPPORTED)
        assertTrue(audibilityFrom(5, false))
        assertFalse(audibilityFrom(5, true))
        assertFalse(audibilityFrom(0, false))
    }

    @Test
    fun recordingReleaseHelperIsIdempotentAndSwallowsFailures() {
        var calls = 0
        releaseVoiceRouteForRecording { calls += 1 }
        releaseVoiceRouteForRecording { calls += 1 }
        assertEquals(2, calls)

        releaseVoiceRouteForRecording { throw IllegalStateException("detached") }
        releaseVoiceRouteForRecording {}
    }
}
