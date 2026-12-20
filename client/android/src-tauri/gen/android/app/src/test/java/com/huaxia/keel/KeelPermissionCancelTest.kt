package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelPermissionCancelTest {
    @Test
    fun grantedResultsAreNeverDismissed() {
        assertFalse(isPermissionResultDismissed(granted = true, rationale = false))
        assertFalse(isPermissionResultDismissed(granted = true, rationale = true))
    }

    @Test
    fun aDenialWithRationaleIsNotADismissal() {
        assertFalse(isPermissionResultDismissed(granted = false, rationale = true))
    }

    @Test
    fun aFalseResultWithoutRationaleIsADismissal() {
        assertTrue(isPermissionResultDismissed(granted = false, rationale = false))
    }

    @Test
    fun aDenialWritesTheRequestedMarkerAndUpdatesNotificationGrantSeen() {
        val notification = permissionResultEffects(
            permissionName = "android.permission.POST_NOTIFICATIONS",
            granted = false,
            rationale = true,
        )
        assertEquals(KEY_NOTIFICATION_REQUESTED, notification.requestedMarkerKey)
        assertEquals(false, notification.notificationGrantedSeen)

        val camera = permissionResultEffects(
            permissionName = "android.permission.CAMERA",
            granted = false,
            rationale = true,
        )
        assertEquals(KEY_CAMERA_REQUESTED, camera.requestedMarkerKey)
        assertNull(camera.notificationGrantedSeen)

        val microphone = permissionResultEffects(
            permissionName = "android.permission.RECORD_AUDIO",
            granted = false,
            rationale = true,
        )
        assertEquals(KEY_MICROPHONE_REQUESTED, microphone.requestedMarkerKey)
        assertNull(microphone.notificationGrantedSeen)
    }

    @Test
    fun aGrantWritesTheMarkerAndKeepsNotificationGrantSeenTrue() {
        val notification = permissionResultEffects(
            permissionName = "android.permission.POST_NOTIFICATIONS",
            granted = true,
            rationale = false,
        )
        assertEquals(KEY_NOTIFICATION_REQUESTED, notification.requestedMarkerKey)
        assertEquals(true, notification.notificationGrantedSeen)

        val camera = permissionResultEffects(
            permissionName = "android.permission.CAMERA",
            granted = true,
            rationale = false,
        )
        assertEquals(KEY_CAMERA_REQUESTED, camera.requestedMarkerKey)
        assertNull(camera.notificationGrantedSeen)
    }

    @Test
    fun aDismissedPromptLeavesMarkersAndGrantSeenUnchangedForAllRuntimePermissions() {
        for (permission in listOf(
            "android.permission.POST_NOTIFICATIONS",
            "android.permission.CAMERA",
            "android.permission.RECORD_AUDIO",
        )) {
            val effects = permissionResultEffects(
                permissionName = permission,
                granted = false,
                rationale = false,
            )
            assertNull(
                "$permission must not write a requested marker",
                effects.requestedMarkerKey,
            )
            assertNull(
                "$permission must not touch notification grant-seen",
                effects.notificationGrantedSeen,
            )
        }
    }

    @Test
    fun notificationCancelReadsBackNotDeterminedAndRequestable() {
        // No prior marker/grant-seen: cancel leaves both untouched, so the
        // API 33+ readback stays notDetermined|1.
        assertEquals(
            "notDetermined|1",
            encodeNotificationPermission(
                granted = false,
                enabled = true,
                requested = false,
                grantedSeen = false,
                rationale = { error("rationale must not be read for notDetermined") },
            ),
        )
    }

    @Test
    fun anExistingRequestedPermanentDenialStaysDeniedAfterACancelledShapeResult() {
        // A second/permanent denial also reports rationale=false; the prior
        // requested=true marker is left untouched, so the readback stays denied|0.
        val effects = permissionResultEffects(
            permissionName = "android.permission.POST_NOTIFICATIONS",
            granted = false,
            rationale = false,
        )
        assertNull(effects.requestedMarkerKey)
        assertNull(effects.notificationGrantedSeen)
        assertEquals(
            "denied|0",
            encodeNotificationPermission(
                granted = false,
                enabled = true,
                requested = true,
                grantedSeen = false,
                rationale = { false },
            ),
        )
    }

    @Test
    fun cameraAndMicrophoneCancelReadsBackNotDetermined() {
        for (requested in listOf(false, true)) {
            // Without a prior requested marker a dismissed prompt stays
            // requestable; with one, the prior marker/rationale still decide.
            assertEquals(
                if (requested) "denied|0" else "notDetermined|1",
                encodeRuntimePermission(
                    granted = false,
                    requested = requested,
                    rationale = false,
                    hasActivity = true,
                ),
            )
        }
    }

    @Test
    fun notificationEncoderCoversExistingStates() {
        assertEquals(
            "granted|0",
            encodeNotificationPermission(
                granted = true,
                enabled = true,
                requested = true,
                grantedSeen = true,
                rationale = { error("rationale must not be read when granted") },
            ),
        )
        assertEquals(
            "denied|0",
            encodeNotificationPermission(
                granted = true,
                enabled = false,
                requested = true,
                grantedSeen = true,
                rationale = { error("rationale must not be read when granted") },
            ),
        )
        assertEquals(
            "notDetermined|1",
            encodeNotificationPermission(
                granted = false,
                enabled = true,
                requested = true,
                grantedSeen = true,
                rationale = { error("rationale must not be read after a prior grant") },
            ),
        )
        assertEquals(
            "denied|1",
            encodeNotificationPermission(
                granted = false,
                enabled = true,
                requested = true,
                grantedSeen = false,
                rationale = { true },
            ),
        )
        assertEquals(
            "denied|0",
            encodeNotificationPermission(
                granted = false,
                enabled = true,
                requested = true,
                grantedSeen = false,
                rationale = { false },
            ),
        )
    }
}
