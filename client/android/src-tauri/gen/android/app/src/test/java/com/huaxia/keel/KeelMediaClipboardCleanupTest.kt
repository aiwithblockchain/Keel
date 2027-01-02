package com.huaxia.keel

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * P2-1 fail-closed coverage for `cleanupClipboardStagingDir`: a symlinked
 * staging directory is never followed (and never recreated), normal files are
 * removed without mkdirs, symlinked entries do not touch their targets, and
 * non-directory/mismatched-parent paths delete nothing.
 */
class KeelMediaClipboardCleanupTest {
    private fun tempRoot(name: String): File {
        val root = File(
            System.getProperty("java.io.tmpdir"),
            "keel-clipboard-cleanup-$name-${System.nanoTime()}",
        )
        root.mkdirs()
        return root
    }

    @Test
    fun symlinkedClipboardStagingDirectoryIsSkippedWithoutFollowingOrRecreating() {
        val root = tempRoot("symlink-dir")
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val outside = File(root, "outside").apply { mkdirs() }
            val secret = File(outside, "secret.jpg").apply { writeBytes(byteArrayOf(1, 2, 3)) }
            val staging = File(filesDir, "clipboard-staging")
            Files.createSymbolicLink(staging.toPath(), outside.toPath())

            val removed = cleanupClipboardStagingDir(filesDir, staging)

            assertEquals(0, removed)
            assertTrue("symlinked directory must not be followed", Files.isSymbolicLink(staging.toPath()))
            assertArrayEquals(byteArrayOf(1, 2, 3), secret.readBytes())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun normalClipboardStagingDirectoryDeletesFilesWithoutRecreatingMissingDirectory() {
        val root = tempRoot("normal")
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val staging = File(filesDir, "clipboard-staging").apply { mkdirs() }
            val jpg = File(staging, "keel-clip.jpg").apply { writeBytes(byteArrayOf(4, 5)) }
            val png = File(staging, "keel-clip.png").apply { writeBytes(byteArrayOf(6)) }

            val removed = cleanupClipboardStagingDir(filesDir, staging)

            assertEquals(2, removed)
            assertFalse(jpg.exists())
            assertFalse(png.exists())
            assertTrue("existing directory should remain as an empty dir", staging.isDirectory)
            assertEquals(0, staging.listFiles()?.size ?: 0)

            val freshFilesDir = File(root, "fresh-files").apply { mkdirs() }
            val absent = File(freshFilesDir, "clipboard-staging")
            assertEquals(0, cleanupClipboardStagingDir(freshFilesDir, absent))
            assertFalse("cleanup must not mkdirs the staging directory", absent.exists())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun symlinkedEntryInsideStagingIsUnlinkedWithoutTouchingTarget() {
        val root = tempRoot("symlink-entry")
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val staging = File(filesDir, "clipboard-staging").apply { mkdirs() }
            val target = File(root, "outside-target.jpg").apply { writeBytes(byteArrayOf(7, 8, 9)) }
            val link = File(staging, "keel-clip.jpg")
            Files.createSymbolicLink(link.toPath(), target.toPath())
            val regular = File(staging, "keel-clip.png").apply { writeBytes(byteArrayOf(10)) }

            val removed = cleanupClipboardStagingDir(filesDir, staging)

            assertEquals(2, removed)
            assertFalse(Files.exists(link.toPath(), LinkOption.NOFOLLOW_LINKS))
            assertFalse(regular.exists())
            assertTrue("symlink target outside staging must survive", target.isFile)
            assertArrayEquals(byteArrayOf(7, 8, 9), target.readBytes())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun nonDirectoryOrCanonicalParentMismatchFailsClosed() {
        val root = tempRoot("fail-closed")
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val stagingFile = File(filesDir, "clipboard-staging").apply { writeBytes(byteArrayOf(11)) }
            assertEquals(0, cleanupClipboardStagingDir(filesDir, stagingFile))
            assertTrue(stagingFile.isFile)
            assertArrayEquals(byteArrayOf(11), stagingFile.readBytes())

            val strayParent = File(root, "stray").apply { mkdirs() }
            val strayDir = File(strayParent, "clipboard-staging").apply { mkdirs() }
            val secret = File(strayDir, "secret.jpg").apply { writeBytes(byteArrayOf(12, 13)) }
            assertEquals(0, cleanupClipboardStagingDir(filesDir, strayDir))
            assertTrue("canonical parent outside filesDir must not be deleted", secret.isFile)
            assertArrayEquals(byteArrayOf(12, 13), secret.readBytes())

            val missingFilesDir = File(root, "missing-files")
            assertEquals(0, cleanupClipboardStagingDir(missingFilesDir, strayDir))
            assertTrue(secret.isFile)
        } finally {
            root.deleteRecursively()
        }
    }
}
