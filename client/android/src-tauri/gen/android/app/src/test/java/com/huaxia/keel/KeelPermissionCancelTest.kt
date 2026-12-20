package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelPermissionCancelTest {
    @Test
    fun grantedResultsAreNeverDismissed() {
        for (hadPriorState in listOf(false, true)) {
            assertFalse(
                isPermissionResultDismissed(
                    granted = true,
                    rationale = false,
                    hadPriorState = hadPriorState,
                ),
            )
            assertFalse(
                isPermissionResultDismissed(
                    granted = true,
                    rationale = true,
                    hadPriorState = hadPriorState,
                ),
            )
        }
    }

    @Test
    fun aDenialWithRationaleIsNotADismissal() {
        for (hadPriorState in listOf(false, true)) {
            assertFalse(
                isPermissionResultDismissed(
                    granted = false,
                    rationale = true,
                    hadPriorState = hadPriorState,
                ),
            )
        }
    }

    @Test
    fun aFalseResultWithoutRationaleIsADismissal() {
        assertTrue(
            isPermissionResultDismissed(
                granted = false,
                rationale = false,
                hadPriorState = false,
            ),
        )
    }

    @Test
    fun aFalseResultWithoutRationaleWithPriorStateIsNotADismissal() {
        assertFalse(
            isPermissionResultDismissed(
                granted = false,
                rationale = false,
                hadPriorState = true,
            ),
        )
    }

    @Test
    fun aDenialWritesTheRequestedMarkerAndUpdatesNotificationGrantSeen() {
        val notification = permissionResultEffects(
            permissionName = "android.permission.POST_NOTIFICATIONS",
            granted = false,
            rationale = true,
            requested = false,
            grantedSeen = false,
        )
        assertEquals(KEY_NOTIFICATION_REQUESTED, notification.requestedMarkerKey)
        assertEquals(false, notification.notificationGrantedSeen)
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

        val camera = permissionResultEffects(
            permissionName = "android.permission.CAMERA",
            granted = false,
            rationale = true,
            requested = false,
            grantedSeen = false,
        )
        assertEquals(KEY_CAMERA_REQUESTED, camera.requestedMarkerKey)
        assertNull(camera.notificationGrantedSeen)
        assertEquals(
            "denied|1",
            encodeRuntimePermission(
                granted = false,
                requested = true,
                rationale = true,
                hasActivity = true,
            ),
        )

        val microphone = permissionResultEffects(
            permissionName = "android.permission.RECORD_AUDIO",
            granted = false,
            rationale = true,
            requested = false,
            grantedSeen = false,
        )
        assertEquals(KEY_MICROPHONE_REQUESTED, microphone.requestedMarkerKey)
        assertNull(microphone.notificationGrantedSeen)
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
    fun aGrantWritesTheMarkerAndKeepsNotificationGrantSeenTrue() {
        val notification = permissionResultEffects(
            permissionName = "android.permission.POST_NOTIFICATIONS",
            granted = true,
            rationale = false,
            requested = false,
            grantedSeen = false,
        )
        assertEquals(KEY_NOTIFICATION_REQUESTED, notification.requestedMarkerKey)
        assertEquals(true, notification.notificationGrantedSeen)

        val camera = permissionResultEffects(
            permissionName = "android.permission.CAMERA",
            granted = true,
            rationale = false,
            requested = false,
            grantedSeen = false,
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
                requested = false,
                grantedSeen = false,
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
        // A second/permanent denial also reports rationale=false, but the prior
        // requested=true marker makes it a denial, not a cancel; the result
        // writes the marker and clears grant-seen so the readback stays denied|0.
        val effects = permissionResultEffects(
            permissionName = "android.permission.POST_NOTIFICATIONS",
            granted = false,
            rationale = false,
            requested = true,
            grantedSeen = false,
        )
        assertEquals(KEY_NOTIFICATION_REQUESTED, effects.requestedMarkerKey)
        assertEquals(false, effects.notificationGrantedSeen)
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
    fun aRevokedGrantDeniedWithoutRationaleIsNotDismissalAndClearsGrantSeen() {
        // After an external revocation the grant-seen hint is still set; a
        // denial with rationale=false must be recorded as denied, not treated
        // as a fresh cancel that would stick at notDetermined.
        for ((requested, grantedSeen) in listOf(
            true to false,
            false to true,
            true to true,
        )) {
            val effects = permissionResultEffects(
                permissionName = "android.permission.POST_NOTIFICATIONS",
                granted = false,
                rationale = false,
                requested = requested,
                grantedSeen = grantedSeen,
            )
            assertEquals(KEY_NOTIFICATION_REQUESTED, effects.requestedMarkerKey)
            assertEquals(false, effects.notificationGrantedSeen)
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

    @Test
    fun priorRequestedCameraAndMicrophoneDenialsAreNotDismissals() {
        for ((permission, marker) in listOf(
            "android.permission.CAMERA" to KEY_CAMERA_REQUESTED,
            "android.permission.RECORD_AUDIO" to KEY_MICROPHONE_REQUESTED,
        )) {
            val effects = permissionResultEffects(
                permissionName = permission,
                granted = false,
                rationale = false,
                requested = true,
                grantedSeen = false,
            )
            assertEquals(marker, effects.requestedMarkerKey)
            assertNull(effects.notificationGrantedSeen)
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
    }

    @Test
    fun cameraAndMicrophoneIgnoreNotificationGrantSeenAsPriorState() {
        // Only notifications carry the grant-seen hint; camera/microphone with
        // no requested marker are still treated as a fresh cancelled prompt.
        for (permission in listOf(
            "android.permission.CAMERA",
            "android.permission.RECORD_AUDIO",
        )) {
            val effects = permissionResultEffects(
                permissionName = permission,
                granted = false,
                rationale = false,
                requested = false,
                grantedSeen = true,
            )
            assertNull(effects.requestedMarkerKey)
            assertNull(effects.notificationGrantedSeen)
        }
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

    @Test
    fun permissionRationaleFailsClosedOnThrowable() {
        assertTrue(permissionRationaleOrFailClosed { throw IllegalStateException("probe failed") })
        assertFalse(permissionRationaleOrFailClosed { false })
        assertTrue(permissionRationaleOrFailClosed { true })
    }
}
