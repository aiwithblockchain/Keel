package com.huaxia.keel

import android.content.Intent
import android.provider.MediaStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelMediaPickPlanTest {
    @Test
    fun api33FallsBackFromPhotoPickerToDocumentPickers() {
        val plan = multiPickPlan(33)
        assertEquals(
            listOf(
                MediaStore.ACTION_PICK_IMAGES,
                Intent.ACTION_OPEN_DOCUMENT,
                Intent.ACTION_GET_CONTENT,
            ),
            plan.map { it.action },
        )
        assertFalse(plan.first().allowMultiple)
        assertTrue(plan.drop(1).all { it.allowMultiple })
    }

    @Test
    fun api30to32UsesMultiSelectDocumentPickersOnly() {
        for (sdk in 30..32) {
            val plan = multiPickPlan(sdk)
            assertEquals(
                listOf(Intent.ACTION_OPEN_DOCUMENT, Intent.ACTION_GET_CONTENT),
                plan.map { it.action },
            )
            assertTrue(plan.all { it.allowMultiple })
        }
    }

    @Test
    fun cameraPermissionTimeoutAndUnknownAreBusyNotForbidden() {
        var captures = 0
        val capture = {
            captures++
            "OK"
        }
        assertEquals("BUSY", cameraPickResult("timedOut|0", capture))
        assertEquals("BUSY", cameraPickResult("unknown|0", capture))
        assertEquals(0, captures)
    }

    @Test
    fun cameraPermissionGrantedCapturesAndDeniedIsForbidden() {
        var captures = 0
        val capture = {
            captures++
            "OK"
        }
        assertEquals("OK", cameraPickResult("granted|0", capture))
        assertEquals(1, captures)
        assertEquals("FORBIDDEN", cameraPickResult("denied|0", capture))
        assertEquals("FORBIDDEN", cameraPickResult("denied|1", capture))
        assertEquals(1, captures)
    }
}
