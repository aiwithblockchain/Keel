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
}
