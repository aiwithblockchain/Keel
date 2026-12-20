package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelMicrophonePermissionTest {
    @Test
    fun neverRequestedMicrophoneIsNotDeterminedAndRequestable() {
        assertEquals(
            "notDetermined|1",
            encodeRuntimePermission(
                granted = false,
                requested = false,
                rationale = false,
                hasActivity = true,
            ),
        )
    }

    @Test
    fun aRequestedMicrophoneDenialWithARationaleStaysRequestable() {
        assertEquals(
            "denied|1",
            encodeRuntimePermission(
                granted = false,
                requested = true,
                rationale = true,
                hasActivity = true,
            ),
        )
    }

    @Test
    fun aRequestedMicrophoneDenialWithoutARationaleIsPermanent() {
        assertEquals(
            "denied|0",
            encodeRuntimePermission(
                granted = false,
                requested = true,
                rationale = false,
                hasActivity = true,
            ),
        )
    }

    @Test
    fun grantedMicrophoneWinsOverTheRest() {
        assertEquals(
            "granted|0",
            encodeRuntimePermission(
                granted = true,
                requested = true,
                rationale = false,
                hasActivity = true,
            ),
        )
    }

    @Test
    fun microphoneWithoutAnActivityIsUnknown() {
        assertEquals(
            "unknown|0",
            encodeRuntimePermission(
                granted = false,
                requested = false,
                rationale = false,
                hasActivity = false,
            ),
        )
        assertEquals(
            "unknown|0",
            encodeRuntimePermission(
                granted = false,
                requested = true,
                rationale = true,
                hasActivity = false,
            ),
        )
    }

    @Test
    fun cameraEncoderSharesTheRuntimePermissionEncoding() {
        for (granted in listOf(false, true)) {
            for (requested in listOf(false, true)) {
                for (rationale in listOf(false, true)) {
                    for (hasActivity in listOf(false, true)) {
                        assertEquals(
                            encodeRuntimePermission(granted, requested, rationale, hasActivity),
                            encodeCameraPermission(granted, requested, rationale, hasActivity),
                        )
                    }
                }
            }
        }
    }

    @Test
    fun permissionResultPlanRecordsTheRequestedMarkerForEachRuntimePermission() {
        val notifications = planPermissionResult("android.permission.POST_NOTIFICATIONS")
        assertEquals(KEY_NOTIFICATION_REQUESTED, notifications.requestedMarkerKey)
        assertTrue(notifications.updatesNotificationGrantedSeen)

        val camera = planPermissionResult("android.permission.CAMERA")
        assertEquals(KEY_CAMERA_REQUESTED, camera.requestedMarkerKey)
        assertFalse(camera.updatesNotificationGrantedSeen)

        val microphone = planPermissionResult("android.permission.RECORD_AUDIO")
        assertEquals(KEY_MICROPHONE_REQUESTED, microphone.requestedMarkerKey)
        assertFalse(microphone.updatesNotificationGrantedSeen)

        val unknown = planPermissionResult("android.permission.ACCESS_FINE_LOCATION")
        assertNull(unknown.requestedMarkerKey)
        assertFalse(unknown.updatesNotificationGrantedSeen)
    }
}
