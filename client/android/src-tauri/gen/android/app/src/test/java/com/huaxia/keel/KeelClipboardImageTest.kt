package com.huaxia.keel

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure helpers behind `KeelClipboardImage`: target-name selection, magic and
 * size validation, and the fail-closed staging path check. The Android
 * FileProvider/ClipboardManager handoff itself stays on the device checklist.
 */
class KeelClipboardImageTest {
    private val png = byteArrayOf(
        0x89.toByte(),
        0x50,
        0x4E,
        0x47,
        0x0D,
        0x0A,
        0x1A,
        0x0A,
        0x01,
    )
    private val jpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0x01)

    private fun tempFilesDir(name: String): File {
        val root = File(
            System.getProperty("java.io.tmpdir"),
            "keel-clipboard-image-test-$name-${System.nanoTime()}",
        )
        root.mkdirs()
        return File(root, "files").apply { mkdirs() }
    }

    @Test
    fun fileNamesMatchSupportedMimeOnly() {
        assertEquals("keel-clip.jpg", clipboardImageFileName("image/jpeg"))
        assertEquals("keel-clip.png", clipboardImageFileName("image/png"))
        assertNull(clipboardImageFileName("image/gif"))
        assertNull(clipboardImageFileName(""))
        assertNull(clipboardImageFileName(null))
    }

    @Test
    fun validatesSizeAndMagicPerMime() {
        assertTrue(clipboardImageBytesValid("image/png", png))
        assertTrue(clipboardImageBytesValid("image/jpeg", jpeg))
        assertFalse("magic must match the declared mime", clipboardImageBytesValid("image/png", jpeg))
        assertFalse(clipboardImageBytesValid("image/jpeg", png))
        assertFalse(clipboardImageBytesValid("image/png", png.copyOf(4)))
        assertFalse(clipboardImageBytesValid("image/png", ByteArray(0)))
        assertFalse(clipboardImageBytesValid("image/gif", png))
        assertFalse(clipboardImageBytesValid("image/png", null))
        assertFalse(clipboardImageBytesValid(null, png))
        val atCap = png.copyOf(CLIPBOARD_IMAGE_MAX_BYTES)
        assertTrue(clipboardImageBytesValid("image/png", atCap))
        val overCap = png.copyOf(CLIPBOARD_IMAGE_MAX_BYTES + 1)
        assertFalse(clipboardImageBytesValid("image/png", overCap))
    }

    @Test
    fun stagingTargetStaysUnderFilesDirClipboardStaging() {
        val filesDir = tempFilesDir("target")
        val target = clipboardImageStagingTarget(filesDir, "image/png")
        assertNotNull(target)
        val resolved = requireNotNull(target)
        assertEquals("clipboard-staging", resolved.parentFile!!.name)
        assertEquals("keel-clip.png", resolved.name)
        assertEquals(
            File(filesDir.canonicalFile, "clipboard-staging").canonicalFile,
            resolved.parentFile!!.canonicalFile,
        )
        assertNull(clipboardImageStagingTarget(filesDir, "image/gif"))
        assertNull(clipboardImageStagingTarget(filesDir, null))
        assertNull(clipboardImageStagingTarget(null, "image/png"))
        filesDir.parentFile!!.deleteRecursively()
    }

    @Test
    fun symlinkedStagingDirectoryOrTargetFailsClosed() {
        val filesDir = tempFilesDir("symlink")
        val outside = File(filesDir.parentFile!!, "outside").apply { mkdirs() }
        val staging = File(filesDir, "clipboard-staging")
        java.nio.file.Files.createSymbolicLink(staging.toPath(), outside.toPath())
        assertNull(clipboardImageStagingTarget(filesDir, "image/png"))

        staging.delete()
        staging.mkdirs()
        val outsideFile = File(outside, "outside.jpg").apply { writeBytes(jpeg) }
        val link = File(staging, "keel-clip.jpg")
        java.nio.file.Files.createSymbolicLink(link.toPath(), outsideFile.toPath())
        assertNull(clipboardImageStagingTarget(filesDir, "image/jpeg"))

        staging.deleteRecursively()
        val fileInsteadOfDir = File(filesDir, "clipboard-staging").apply { writeBytes(byteArrayOf(1)) }
        assertNull(clipboardImageStagingTarget(filesDir, "image/png"))
        fileInsteadOfDir.delete()
        filesDir.parentFile!!.deleteRecursively()
    }
}
