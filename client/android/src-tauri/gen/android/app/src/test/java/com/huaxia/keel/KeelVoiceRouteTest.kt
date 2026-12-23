package com.huaxia.keel

import android.media.AudioDeviceInfo
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelVoiceRouteTest {
    @Test
    fun earpiecePresenceComesFromOutputDevices() {
        assertTrue(
            hasBuiltInEarpiece(
                listOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE),
            ),
        )
        assertFalse(hasBuiltInEarpiece(listOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)))
        assertFalse(hasBuiltInEarpiece(emptyList()))
    }

    @Test
    fun externalRouteClassifiesWiredBluetoothAndCar() {
        assertEquals("none", classifyExternalRoute(emptyList(), sdkInt = 31))
        assertEquals(
            "none",
            classifyExternalRoute(listOf(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE), sdkInt = 31),
        )
        for (type in
            listOf(
                AudioDeviceInfo.TYPE_WIRED_HEADSET,
                AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
                AudioDeviceInfo.TYPE_USB_HEADSET,
            )) {
            assertEquals("wired", classifyExternalRoute(listOf(type), sdkInt = 31))
        }
        assertEquals(
            "bluetooth",
            classifyExternalRoute(listOf(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP), sdkInt = 31),
        )
        assertEquals(
            "bluetooth",
            classifyExternalRoute(listOf(AudioDeviceInfo.TYPE_BLUETOOTH_SCO), sdkInt = 31),
        )
        assertEquals(
            "bluetooth",
            classifyExternalRoute(listOf(AudioDeviceInfo.TYPE_BLE_HEADSET), sdkInt = 31),
        )
        assertEquals(
            "bluetooth",
            classifyExternalRoute(listOf(AudioDeviceInfo.TYPE_BLE_SPEAKER), sdkInt = 31),
        )
        assertEquals(
            "car",
            classifyExternalRoute(listOf(AudioDeviceInfo.TYPE_BUS), sdkInt = 31),
        )
    }

    @Test
    fun externalRoutePriorityIsWiredThenBluetoothThenCar() {
        val all =
            listOf(
                AudioDeviceInfo.TYPE_BUS,
                AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
                AudioDeviceInfo.TYPE_WIRED_HEADSET,
            )
        assertEquals("wired", classifyExternalRoute(all, sdkInt = 31))
        assertEquals(
            "bluetooth",
            classifyExternalRoute(
                listOf(AudioDeviceInfo.TYPE_BUS, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP),
                sdkInt = 31,
            ),
        )
    }

    @Test
    fun bleTypesOnlyClassifyOnApi31AndAbove() {
        assertEquals(
            "none",
            classifyExternalRoute(listOf(AudioDeviceInfo.TYPE_BLE_HEADSET), sdkInt = 30),
        )
    }

    @Test
    fun handsetLocalRoutesReportSpeakerInsteadOfForcingCommunicationRoute() {
        for (requested in listOf("earpiece", "speaker")) {
            val plan =
                planVoiceRoute(
                    route = requested,
                    hasEarpiece = true,
                    external = "none",
                    foreground = true,
                )
            assertEquals(VoiceRoutePlanKind.APPLY_LOCAL, plan.kind)
            assertEquals("speaker", plan.appliedRoute)
            assertEquals("OK|speaker|none", encodeSetRouteReply(plan))
        }
    }

    @Test
    fun externalDeviceTakesPriorityAndStillAcceptsTheRequest() {
        for (route in listOf("earpiece", "speaker")) {
            val plan =
                planVoiceRoute(
                    route = route,
                    hasEarpiece = true,
                    external = "wired",
                    foreground = true,
                )
            assertEquals(VoiceRoutePlanKind.APPLY_EXTERNAL, plan.kind)
            assertEquals("OK|external|wired", encodeSetRouteReply(plan))
        }
    }

    @Test
    fun tabletWithoutEarpieceFallsBackToSpeakerAndRefusesEarpiece() {
        assertEquals(
            "OK|speaker|none",
            encodeSetRouteReply(
                planVoiceRoute(
                    route = "speaker",
                    hasEarpiece = false,
                    external = "none",
                    foreground = true,
                ),
            ),
        )
        assertEquals(
            "FAIL|unavailable|none|none",
            encodeSetRouteReply(
                planVoiceRoute(
                    route = "earpiece",
                    hasEarpiece = false,
                    external = "none",
                    foreground = true,
                ),
            ),
        )
    }

    @Test
    fun backgroundAndInvalidTargetsFailClosed() {
        assertEquals(
            "FAIL|session|none|none",
            encodeSetRouteReply(
                planVoiceRoute(
                    route = "earpiece",
                    hasEarpiece = true,
                    external = "none",
                    foreground = false,
                ),
            ),
        )
        assertEquals(
            "FAIL|session|none|bluetooth",
            encodeSetRouteReply(
                planVoiceRoute(
                    route = "speaker",
                    hasEarpiece = true,
                    external = "bluetooth",
                    foreground = false,
                ),
            ),
        )
        assertEquals(
            "FAIL|unavailable|none|none",
            encodeSetRouteReply(
                planVoiceRoute(
                    route = "external",
                    hasEarpiece = true,
                    external = "none",
                    foreground = true,
                ),
            ),
        )
    }

    @Test
    fun externalRouteClassifiesLineOutputsAndHearingAids() {
        for (type in
            listOf(
                AudioDeviceInfo.TYPE_LINE_ANALOG,
                AudioDeviceInfo.TYPE_AUX_LINE,
                AudioDeviceInfo.TYPE_HDMI,
                AudioDeviceInfo.TYPE_HDMI_ARC,
            )) {
            assertEquals("wired", classifyExternalRoute(listOf(type), sdkInt = 31))
        }
        assertEquals(
            "bluetooth",
            classifyExternalRoute(listOf(AudioDeviceInfo.TYPE_HEARING_AID), sdkInt = 28),
        )
        assertEquals(
            "none",
            classifyExternalRoute(listOf(AudioDeviceInfo.TYPE_HEARING_AID), sdkInt = 27),
        )
    }

    @Test
    fun audibilityUsesOnlyMediaVolumeAndStreamMute() {
        assertTrue(audibilityFrom(5, false))
        assertTrue(audibilityFrom(1, false))
        assertFalse(audibilityFrom(0, false))
        assertFalse(audibilityFrom(5, true))
        assertFalse(audibilityFrom(0, true))
    }

    @Test
    fun externalDisconnectPlanReportsSpeakerWhenRouteControlUnsupported() {
        val idle =
            planExternalDisconnect(
                hasEarpiece = true,
                sessionActive = false,
                localApplied = false,
            )
        assertEquals("speaker", idle.fallbackRoute)
        assertTrue(idle.emitRouteApplied)
        assertFalse(idle.emitRouteFailed)

        val applied =
            planExternalDisconnect(
                hasEarpiece = true,
                sessionActive = true,
                localApplied = true,
            )
        assertEquals("speaker", applied.fallbackRoute)
        assertTrue(applied.emitRouteApplied)
        assertFalse(applied.emitRouteFailed)

        val handsetFailure =
            planExternalDisconnect(
                hasEarpiece = true,
                sessionActive = true,
                localApplied = false,
            )
        assertEquals("speaker", handsetFailure.fallbackRoute)
        assertFalse(handsetFailure.emitRouteApplied)
        assertTrue(handsetFailure.emitRouteFailed)

        val tabletFailure =
            planExternalDisconnect(
                hasEarpiece = false,
                sessionActive = true,
                localApplied = false,
            )
        assertEquals("speaker", tabletFailure.fallbackRoute)
        assertFalse(tabletFailure.emitRouteApplied)
        assertTrue(tabletFailure.emitRouteFailed)
    }

    @Test
    fun externalDisconnectPlanUsesEarpieceOnlyWhenRouteControlSupported() {
        val supportedIdle =
            planExternalDisconnect(
                hasEarpiece = true,
                sessionActive = false,
                localApplied = false,
                supported = true,
            )
        assertEquals("earpiece", supportedIdle.fallbackRoute)
        assertTrue(supportedIdle.emitRouteApplied)
        assertFalse(supportedIdle.emitRouteFailed)

        val supportedApplied =
            planExternalDisconnect(
                hasEarpiece = true,
                sessionActive = true,
                localApplied = true,
                supported = true,
            )
        assertEquals("earpiece", supportedApplied.fallbackRoute)
        assertTrue(supportedApplied.emitRouteApplied)

        val supportedFailure =
            planExternalDisconnect(
                hasEarpiece = true,
                sessionActive = true,
                localApplied = false,
                supported = true,
            )
        assertEquals("earpiece", supportedFailure.fallbackRoute)
        assertFalse(supportedFailure.emitRouteApplied)
        assertTrue(supportedFailure.emitRouteFailed)

        val supportedTablet =
            planExternalDisconnect(
                hasEarpiece = false,
                sessionActive = false,
                localApplied = false,
                supported = true,
            )
        assertEquals("speaker", supportedTablet.fallbackRoute)
    }

    @Test
    fun capabilityTupleReportsRouteControlUnsupported() {
        assertFalse(VOICE_ROUTE_SUPPORTED)
        assertEquals(
            "0|handset|1|1|none|1",
            encodeVoiceCapabilities(
                supported = VOICE_ROUTE_SUPPORTED,
                formFactor = "handset",
                hasEarpiece = true,
                hasProximity = true,
                external = "none",
                audible = true,
            ),
        )
        assertEquals(
            "0|tablet|0|0|none|1",
            encodeVoiceCapabilities(
                supported = false,
                formFactor = "tablet",
                hasEarpiece = false,
                hasProximity = false,
                external = "none",
                audible = true,
            ),
        )
        assertEquals(
            "0|handset|1|1|bluetooth|0",
            encodeVoiceCapabilities(
                supported = false,
                formFactor = "handset",
                hasEarpiece = true,
                hasProximity = true,
                external = "bluetooth",
                audible = false,
            ),
        )
    }

    @Test
    fun androidVoicePlaybackNeverForcesCommunicationModeOrDevice() {
        val source = voiceRouteSource()
        assertFalse(source.contains("MODE_IN_COMMUNICATION"))
        assertFalse(source.contains("setCommunicationDevice("))
        assertFalse(source.contains("availableCommunicationDevices"))
        assertFalse(source.contains("communicationModeConfirmed"))
        assertFalse(source.contains("isSpeakerphoneOn = route"))
        assertTrue(source.contains("clearCommunicationDevice()"))
        assertTrue(source.contains("AudioManager.MODE_NORMAL"))
        assertTrue(source.contains("internal const val VOICE_ROUTE_SUPPORTED = false"))
        assertTrue(source.contains("activeRoute = \"speaker\""))
        assertTrue(source.contains("private fun stopForcedRouteOnMain()"))
        assertTrue(source.contains("private fun requestAudibilityMonitor()"))
        assertTrue(source.contains("else if (!VOICE_ROUTE_SUPPORTED && audibilityRequested)"))
    }

    @Test
    fun audibilityEmitStaysBehindMonitorGate() {
        val source = voiceRouteSource()
        val reevaluate =
            voiceRouteFunctionBody(source, "private fun reevaluateAudibility(audio: AudioManager)")
        val sampleAt = reevaluate.indexOf("audibilityGate.sample(audible)")
        val emitAt = reevaluate.indexOf("emit(\"audibility\"")
        assertTrue("reevaluateAudibility must sample the monitor gate", sampleAt >= 0)
        assertTrue("reevaluateAudibility must emit audibility", emitAt >= 0)
        assertTrue("audibility emit must follow gate.sample", sampleAt < emitAt)
        assertTrue(
            "non-monitoring sample must return before emit",
            reevaluate.contains("val changed = audibilityGate.sample(audible) ?: return"),
        )

        val stop = voiceRouteFunctionBody(source, "private fun stopAudibilityMonitor()")
        assertTrue(stop.contains("audibilityGate.stop()"))

        val start = voiceRouteFunctionBody(source, "private fun startAudibilityMonitor(audio: AudioManager)")
        assertTrue(start.contains("audibilityGate.start()"))

        assertEquals(1, Regex("emit\\(\"audibility\"").findAll(source).count())
    }
}

private fun voiceRouteFunctionBody(source: String, signature: String): String {
    val start = source.indexOf(signature)
    require(start >= 0) { "missing $signature" }
    val open = source.indexOf('{', start)
    require(open >= 0) { "missing body for $signature" }
    var depth = 0
    for (index in open until source.length) {
        when (source[index]) {
            '{' -> depth += 1
            '}' -> {
                depth -= 1
                if (depth == 0) {
                    return source.substring(open, index + 1)
                }
            }
        }
    }
    error("unterminated body for $signature")
}

private fun voiceRouteSource(): String {
    val relative = "src/main/java/com/huaxia/keel/KeelVoiceRoute.kt"
    var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
    while (dir != null) {
        for (
            candidate in
                listOf(
                    File(dir, relative),
                    File(dir, "client/android/src-tauri/gen/android/app/$relative"),
                )
        ) {
            if (candidate.isFile) {
                return candidate.readText()
            }
        }
        dir = dir.parentFile
    }
    error("KeelVoiceRoute.kt not found from ${System.getProperty("user.dir")}")
}
