package com.huaxia.keel

import android.Manifest
import android.os.Build
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelMediaLibraryTest {
    private fun granted(vararg allowed: String): (String) -> Boolean =
        { permission -> allowed.contains(permission) }

    @Test
    fun api33RequiresReadMediaImages() {
        val sdk = Build.VERSION_CODES.TIRAMISU
        assertTrue(hasLibraryAccess(sdk, granted(Manifest.permission.READ_MEDIA_IMAGES)))
        assertFalse(hasLibraryAccess(sdk, granted()))
        assertFalse(hasLibraryAccess(sdk, granted(Manifest.permission.READ_EXTERNAL_STORAGE)))
    }

    @Test
    fun api34AcceptsPartialAccessGrant() {
        val sdk = Build.VERSION_CODES.UPSIDE_DOWN_CAKE
        assertTrue(
            hasLibraryAccess(sdk, granted(Manifest.permission.READ_MEDIA_IMAGES)),
        )
        assertTrue(
            hasLibraryAccess(
                sdk,
                granted(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED),
            ),
        )
        assertFalse(hasLibraryAccess(sdk, granted()))
    }

    @Test
    fun api30To32UseReadExternalStorage() {
        for (sdk in listOf(Build.VERSION_CODES.R, Build.VERSION_CODES.S_V2)) {
            assertTrue(hasLibraryAccess(sdk, granted(Manifest.permission.READ_EXTERNAL_STORAGE)))
            assertFalse(hasLibraryAccess(sdk, granted(Manifest.permission.READ_MEDIA_IMAGES)))
        }
    }

    @Test
    fun libraryKeyMatchesTheRustFnv1aVector() {
        assertEquals("af63dc4c8601ec8c", libraryKey("a"))
        assertEquals("fac6d3311ce4a379", libraryKey("L0/001,asset-id"))
        assertEquals(16, libraryKey("7").length)
        assertFalse(libraryKey("7").contains('/'))
    }
}
