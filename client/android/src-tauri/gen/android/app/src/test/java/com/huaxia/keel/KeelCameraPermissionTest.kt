package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Test

class KeelCameraPermissionTest {
    @Test
    fun neverRequestedIsNotDeterminedAndRequestable() {
        assertEquals(
            "notDetermined|1",
            encodeCameraPermission(
                granted = false,
                requested = false,
                rationale = false,
                hasActivity = true,
            ),
        )
    }

    @Test
    fun aRequestedDenialWithARationaleStaysRequestable() {
        assertEquals(
            "denied|1",
            encodeCameraPermission(
                granted = false,
                requested = true,
                rationale = true,
                hasActivity = true,
            ),
        )
    }

    @Test
    fun aRequestedDenialWithoutARationaleIsPermanent() {
        assertEquals(
            "denied|0",
            encodeCameraPermission(
                granted = false,
                requested = true,
                rationale = false,
                hasActivity = true,
            ),
        )
    }

    @Test
    fun grantedWinsOverTheRest() {
        assertEquals(
            "granted|0",
            encodeCameraPermission(
                granted = true,
                requested = true,
                rationale = false,
                hasActivity = true,
            ),
        )
    }

    @Test
    fun aDenialWithoutAnActivityIsUnknown() {
        assertEquals(
            "unknown|0",
            encodeCameraPermission(
                granted = false,
                requested = true,
                rationale = true,
                hasActivity = false,
            ),
        )
    }
}
