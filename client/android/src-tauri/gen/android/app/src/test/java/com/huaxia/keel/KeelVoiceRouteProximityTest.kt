package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelVoiceRouteProximityTest {
    @Test
    fun nearEventUsesStrictlyBelowMaxRangeAndDefendsBadInputs() {
        assertTrue(isNearProximityEvent(floatArrayOf(0f), 5f))
        assertTrue(isNearProximityEvent(floatArrayOf(2.5f), 5f))
        assertFalse(isNearProximityEvent(floatArrayOf(5f), 5f))
        assertFalse(isNearProximityEvent(floatArrayOf(6f), 5f))
        assertFalse(isNearProximityEvent(floatArrayOf(0f), 0f))
        assertFalse(isNearProximityEvent(floatArrayOf(0f), -1f))
        assertFalse(isNearProximityEvent(floatArrayOf(0f), Float.NaN))
        assertFalse(isNearProximityEvent(floatArrayOf(0f), Float.POSITIVE_INFINITY))
        assertFalse(isNearProximityEvent(floatArrayOf(0f), Float.NEGATIVE_INFINITY))
        assertFalse(isNearProximityEvent(floatArrayOf(Float.NaN), 5f))
        assertFalse(isNearProximityEvent(floatArrayOf(Float.POSITIVE_INFINITY), 5f))
        assertFalse(isNearProximityEvent(floatArrayOf(Float.NEGATIVE_INFINITY), 5f))
        assertFalse(isNearProximityEvent(floatArrayOf(), 5f))
        assertFalse(isNearProximityEvent(floatArrayOf(0f, 0f), 5f))
    }

    @Test
    fun proximityIsNeverEnabledWhileVoiceRoutingIsUnsupported() {
        val base = ProximityInputs(
            supported = false,
            active = true,
            hasEarpiece = true,
            hasProximitySensor = true,
            external = "none",
            foreground = true,
            sessionActive = true,
            activeRoute = "earpiece",
        )
        assertFalse(base.allowed())
        assertFalse(base.copy(activeRoute = "speaker").allowed())
        assertFalse(VOICE_ROUTE_SUPPORTED)
    }

    @Test
    fun proximityRequiresSupportedEarpieceRouteAndAllOtherConditions() {
        val base = ProximityInputs(
            supported = true,
            active = true,
            hasEarpiece = true,
            hasProximitySensor = true,
            external = "none",
            foreground = true,
            sessionActive = true,
            activeRoute = "earpiece",
        )
        assertTrue(base.allowed())
        assertFalse(base.copy(activeRoute = "speaker").allowed())

        assertFalse(base.copy(supported = false).allowed())
        assertFalse(base.copy(active = false).allowed())
        assertFalse(base.copy(hasEarpiece = false).allowed())
        assertFalse(base.copy(hasProximitySensor = false).allowed())
        assertFalse(base.copy(external = "wired").allowed())
        assertFalse(base.copy(external = "bluetooth").allowed())
        assertFalse(base.copy(external = "car").allowed())
        assertFalse(base.copy(foreground = false).allowed())
        assertFalse(base.copy(sessionActive = false).allowed())
        assertFalse(base.copy(activeRoute = null).allowed())
    }

    @Test
    fun gateIgnoresInitialWindowIncludingBoundary() {
        val gate = ProximityGate()
        gate.enable(nowMs = 1_000L)
        assertFalse(gate.onSample(nowMs = 1_499L, near = true))
        assertNull(gate.onDebounceElapsed(nowMs = 2_000L))
        assertTrue(gate.onSample(nowMs = 1_500L, near = true))
        assertNull(gate.onDebounceElapsed(nowMs = 1_619L))
        assertEquals(true, gate.onDebounceElapsed(nowMs = 1_620L))
    }

    @Test
    fun gateDebouncesAndMergesRapidSamples() {
        val gate = ProximityGate()
        gate.enable(nowMs = 0L)
        assertNull(gate.onDebounceElapsed(nowMs = 500L))
        assertTrue(gate.onSample(nowMs = 500L, near = true))
        assertTrue(gate.onSample(nowMs = 550L, near = false))
        assertTrue(gate.onSample(nowMs = 600L, near = true))
        assertEquals(720L, gate.deadlineMs())
        assertNull(gate.onDebounceElapsed(nowMs = 620L))
        assertNull(gate.onDebounceElapsed(nowMs = 719L))
        assertEquals(true, gate.onDebounceElapsed(nowMs = 720L))
    }

    @Test
    fun gateCapsContinuousSamplesAtMaxWait() {
        val gate = ProximityGate()
        gate.enable(nowMs = 0L)
        assertTrue(gate.onSample(nowMs = 500L, near = true))
        assertEquals(620L, gate.deadlineMs())
        assertTrue(gate.onSample(nowMs = 600L, near = true))
        assertEquals(720L, gate.deadlineMs())
        assertTrue(gate.onSample(nowMs = 650L, near = true))
        assertEquals(750L, gate.deadlineMs())
        for (t in 700L..750L step 50L) {
            assertTrue(gate.onSample(nowMs = t, near = true))
            assertTrue((gate.deadlineMs() ?: Long.MAX_VALUE) <= 750L)
        }
        assertNull(gate.onDebounceElapsed(nowMs = 749L))
        assertEquals(true, gate.onDebounceElapsed(nowMs = 750L))
    }

    @Test
    fun gateSilencesFirstConfirmedFarButEmitsFirstNear() {
        val gate = ProximityGate()
        gate.enable(nowMs = 0L)
        assertTrue(gate.onSample(nowMs = 500L, near = false))
        assertNull(gate.onDebounceElapsed(nowMs = 620L))
        assertTrue(gate.onSample(nowMs = 700L, near = false))
        assertNull(gate.onDebounceElapsed(nowMs = 820L))

        assertTrue(gate.onSample(nowMs = 900L, near = true))
        assertEquals(true, gate.onDebounceElapsed(nowMs = 1_020L))
        assertTrue(gate.onSample(nowMs = 1_100L, near = false))
        assertEquals(false, gate.onDebounceElapsed(nowMs = 1_220L))
    }

    @Test
    fun gateDropsRepeatedConfirmedStates() {
        val gate = ProximityGate()
        gate.enable(nowMs = 0L)
        assertTrue(gate.onSample(nowMs = 500L, near = true))
        assertEquals(true, gate.onDebounceElapsed(nowMs = 620L))

        assertTrue(gate.onSample(nowMs = 700L, near = true))
        assertNull(gate.onDebounceElapsed(nowMs = 820L))

        assertTrue(gate.onSample(nowMs = 900L, near = false))
        assertEquals(false, gate.onDebounceElapsed(nowMs = 1_020L))
        assertTrue(gate.onSample(nowMs = 1_100L, near = false))
        assertNull(gate.onDebounceElapsed(nowMs = 1_220L))

        assertTrue(gate.onSample(nowMs = 1_300L, near = true))
        assertEquals(true, gate.onDebounceElapsed(nowMs = 1_420L))
    }

    @Test
    fun gateDisableStopsAllOutputAndReenableRestartsInitialWindow() {
        val gate = ProximityGate()
        gate.enable(nowMs = 0L)
        assertTrue(gate.onSample(nowMs = 500L, near = true))
        gate.disable()

        assertFalse(gate.isActive)
        assertFalse(gate.onSample(nowMs = 600L, near = true))
        assertNull(gate.onDebounceElapsed(nowMs = 620L))
        assertNull(gate.onDebounceElapsed(nowMs = 2_000L))

        gate.enable(nowMs = 1_000L)
        assertTrue(gate.isActive)
        assertFalse(gate.onSample(nowMs = 1_499L, near = true))
        assertTrue(gate.onSample(nowMs = 1_500L, near = true))
        assertEquals(true, gate.onDebounceElapsed(nowMs = 1_620L))
    }
}

private data class ProximityInputs(
    val supported: Boolean,
    val active: Boolean,
    val hasEarpiece: Boolean,
    val hasProximitySensor: Boolean,
    val external: String,
    val foreground: Boolean,
    val sessionActive: Boolean,
    val activeRoute: String?,
) {
    fun allowed(): Boolean =
        shouldEnableProximity(
            supported = supported,
            active = active,
            hasEarpiece = hasEarpiece,
            hasProximitySensor = hasProximitySensor,
            external = external,
            foreground = foreground,
            sessionActive = sessionActive,
            activeRoute = activeRoute,
        )
}
