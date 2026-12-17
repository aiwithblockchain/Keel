package com.huaxia.keel

import android.media.AudioDeviceInfo
import android.media.AudioManager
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
    fun handsetAppliesRequestedLocalRoute() {
        assertEquals(
            "OK|earpiece|none",
            encodeSetRouteReply(
                planVoiceRoute(
                    route = "earpiece",
                    hasEarpiece = true,
                    external = "none",
                    foreground = true,
                ),
            ),
        )
        assertEquals(
            "OK|speaker|none",
            encodeSetRouteReply(
                planVoiceRoute(
                    route = "speaker",
                    hasEarpiece = true,
                    external = "none",
                    foreground = true,
                ),
            ),
        )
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
    fun externalDisconnectPlanPrefersEarpieceOnHandsetAndReportsFailure() {
        val idle =
            planExternalDisconnect(
                hasEarpiece = true,
                sessionActive = false,
                localApplied = false,
            )
        assertEquals("earpiece", idle.fallbackRoute)
        assertTrue(idle.emitRouteApplied)
        assertFalse(idle.emitRouteFailed)

        val applied =
            planExternalDisconnect(
                hasEarpiece = true,
                sessionActive = true,
                localApplied = true,
            )
        assertEquals("earpiece", applied.fallbackRoute)
        assertTrue(applied.emitRouteApplied)
        assertFalse(applied.emitRouteFailed)

        val handsetFailure =
            planExternalDisconnect(
                hasEarpiece = true,
                sessionActive = true,
                localApplied = false,
            )
        assertEquals("earpiece", handsetFailure.fallbackRoute)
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
    fun focusChangesClassifyPermanentTransientAndGain() {
        assertEquals(
            VoiceFocusChangeKind.LOSS_PERMANENT,
            classifyFocusChange(AudioManager.AUDIOFOCUS_LOSS),
        )
        assertEquals(
            VoiceFocusChangeKind.LOSS_TRANSIENT,
            classifyFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT),
        )
        assertEquals(
            VoiceFocusChangeKind.IGNORE,
            classifyFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK),
        )
        assertEquals(
            VoiceFocusChangeKind.GAIN,
            classifyFocusChange(AudioManager.AUDIOFOCUS_GAIN),
        )
        assertEquals(VoiceFocusChangeKind.IGNORE, classifyFocusChange(99))
        assertTrue(shouldBeginInterruption(false, true, "earpiece"))
        assertTrue(shouldBeginInterruption(false, false, "external"))
        assertFalse(shouldBeginInterruption(false, false, null))
        assertFalse(shouldBeginInterruption(true, true, "earpiece"))
    }

    @Test
    fun canDuckIsIgnoredAndNeverTearsDownOrAbandons() {
        val duck = AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK
        assertFalse(focusChangeTearsDownSession(duck, false, true, "earpiece"))
        assertFalse(focusChangeTearsDownSession(duck, false, false, "external"))
        assertFalse(focusChangeAbandonsFocus(duck))

        val transient = AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
        assertTrue(focusChangeTearsDownSession(transient, false, true, "earpiece"))
        assertFalse(focusChangeTearsDownSession(transient, true, true, "earpiece"))
        assertFalse(focusChangeAbandonsFocus(transient))

        val permanent = AudioManager.AUDIOFOCUS_LOSS
        assertTrue(focusChangeTearsDownSession(permanent, false, true, "earpiece"))
        assertTrue(focusChangeAbandonsFocus(permanent))

        val gain = AudioManager.AUDIOFOCUS_GAIN
        assertFalse(focusChangeTearsDownSession(gain, false, true, "earpiece"))
        assertFalse(focusChangeAbandonsFocus(gain))
    }

    @Test
    fun communicationModeRequiresReadBackConfirmation() {
        assertTrue(communicationModeConfirmed(AudioManager.MODE_IN_COMMUNICATION))
        assertFalse(communicationModeConfirmed(AudioManager.MODE_NORMAL))
        assertFalse(communicationModeConfirmed(AudioManager.MODE_RINGTONE))
    }

    @Test
    fun capabilityTupleMatchesRustParserShape() {
        assertEquals(
            "1|handset|1|1|none|1",
            encodeVoiceCapabilities(
                supported = true,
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
    }
}
