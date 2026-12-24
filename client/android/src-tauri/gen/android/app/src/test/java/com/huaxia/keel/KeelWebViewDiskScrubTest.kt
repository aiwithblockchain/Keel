package com.huaxia.keel

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class KeelWebViewDiskScrubTest {
    @get:Rule
    val temporaryFolder = TemporaryFolder()

    private lateinit var dataDir: File
    private lateinit var marker: File
    private lateinit var keystore: File
    private lateinit var webViewDir: File

    @Before
    fun setUp() {
        dataDir = temporaryFolder.root
        marker = File(dataDir, KeelWebViewDiskScrub.MARKER_FILE)
        keystore = File(dataDir, "keystore.v1")
        webViewDir = File(dataDir, KeelWebViewDiskScrub.WEBVIEW_DIR)
    }

    @Test
    fun armedWithMissingKeystorePromotesBeforeDeleteAndWritesSuccess() {
        writeMarker(KeelWebViewDiskState.ARMED)
        val sentinel = seedWebView()
        val writes = mutableListOf<KeelWebViewDiskState>()

        val outcome = KeelWebViewDiskScrub.scrub(
            dataDir = dataDir,
            persist = { file, state ->
                writes += state
                KeelWebViewDiskScrub.persistState(file, state)
            },
        )

        assertEquals(KeelWebViewDiskScrubOutcome.SUCCESS, outcome)
        assertEquals(
            listOf(KeelWebViewDiskState.REQUIRED, KeelWebViewDiskState.SUCCESS),
            writes,
        )
        assertFalse(pathExists(webViewDir))
        assertFalse(sentinel.exists())
        assertEquals(KeelWebViewDiskState.SUCCESS, KeelWebViewDiskScrub.readState(marker))
        assertTrue(tempFiles().isEmpty())
    }

    @Test
    fun armedWithZeroLengthRegularKeystoreAlsoPromotesAndDeletes() {
        writeMarker(KeelWebViewDiskState.ARMED)
        keystore.writeBytes(ByteArray(0))
        seedWebView()

        val outcome = KeelWebViewDiskScrub.scrub(dataDir)

        assertEquals(KeelWebViewDiskScrubOutcome.SUCCESS, outcome)
        assertFalse(pathExists(webViewDir))
        assertEquals(KeelWebViewDiskState.SUCCESS, KeelWebViewDiskScrub.readState(marker))
    }

    @Test
    fun failedAttemptKeepsSentinelAndNextCallRetries() {
        writeMarker(KeelWebViewDiskState.FAILED)
        keystore.writeBytes(ByteArray(0))
        val sentinel = seedWebView()

        val failed = KeelWebViewDiskScrub.scrub(
            dataDir = dataDir,
            deleteWebView = { /* simulate a partially locked LevelDB directory */ },
        )

        assertEquals(KeelWebViewDiskScrubOutcome.FAILED, failed)
        assertTrue(pathExists(webViewDir))
        assertTrue(sentinel.exists())
        assertEquals(KeelWebViewDiskState.FAILED, KeelWebViewDiskScrub.readState(marker))

        val retried = KeelWebViewDiskScrub.scrub(dataDir)

        assertEquals(KeelWebViewDiskScrubOutcome.SUCCESS, retried)
        assertFalse(pathExists(webViewDir))
        assertEquals(KeelWebViewDiskState.SUCCESS, KeelWebViewDiskScrub.readState(marker))
    }

    @Test
    fun nonzeroSymlinkDirectoryAndUnknownKeystoreNeverDelete() {
        val cases = listOf("nonzero", "symlink", "directory")
        for (case in cases) {
            val dir = temporaryFolder.newFolder("keystore-$case")
            val caseMarker = File(dir, KeelWebViewDiskScrub.MARKER_FILE)
            val caseKeystore = File(dir, "keystore.v1")
            val caseWebView = File(dir, KeelWebViewDiskScrub.WEBVIEW_DIR)
            caseMarker.writeText(KeelWebViewDiskState.ARMED.wire)
            val sentinel = seedWebView(caseWebView)
            when (case) {
                "nonzero" -> caseKeystore.writeText("vault")
                "directory" -> assertTrue(caseKeystore.mkdir())
                "symlink" -> {
                    val target = File(dir, "keystore-target").apply { writeText("vault") }
                    Files.createSymbolicLink(caseKeystore.toPath(), target.toPath())
                }
            }

            val outcome = KeelWebViewDiskScrub.scrub(dir)

            assertEquals(case, KeelWebViewDiskScrubOutcome.BLOCKED, outcome)
            assertTrue(case, pathExists(caseWebView))
            assertTrue(case, sentinel.exists())
            assertEquals(case, KeelWebViewDiskState.ARMED, KeelWebViewDiskScrub.readState(caseMarker))
        }

        writeMarker(KeelWebViewDiskState.REQUIRED)
        val sentinel = seedWebView()
        val unknown = KeelWebViewDiskScrub.scrub(
            dataDir = dataDir,
            probeKeystore = { KeelKeystoreState.UNKNOWN },
        )
        assertEquals(KeelWebViewDiskScrubOutcome.BLOCKED, unknown)
        assertTrue(sentinel.exists())
        assertEquals(KeelWebViewDiskState.REQUIRED, KeelWebViewDiskScrub.readState(marker))
    }

    @Test
    fun failedAtomicPromotionDoesNotDeleteWebView() {
        writeMarker(KeelWebViewDiskState.ARMED)
        val sentinel = seedWebView()
        var deleteCalls = 0

        val outcome = KeelWebViewDiskScrub.scrub(
            dataDir = dataDir,
            persist = { _, _ -> false },
            deleteWebView = { deleteCalls++ },
        )

        assertEquals(KeelWebViewDiskScrubOutcome.FAILED, outcome)
        assertEquals(0, deleteCalls)
        assertTrue(sentinel.exists())
        assertEquals(KeelWebViewDiskState.ARMED, KeelWebViewDiskScrub.readState(marker))
    }

    @Test
    fun missingUnknownAndSuccessMarkersDoNotDelete() {
        writeMarker(KeelWebViewDiskState.SUCCESS)
        var deleteCalls = 0
        val successSentinel = seedWebView()
        val success = KeelWebViewDiskScrub.scrub(
            dataDir = dataDir,
            deleteWebView = { deleteCalls++ },
        )
        assertEquals(KeelWebViewDiskScrubOutcome.SKIPPED, success)
        assertEquals(0, deleteCalls)
        assertTrue(successSentinel.exists())

        marker.writeText("corrupt")
        val unknown = KeelWebViewDiskScrub.scrub(
            dataDir = dataDir,
            deleteWebView = { deleteCalls++ },
        )
        assertEquals(KeelWebViewDiskScrubOutcome.SKIPPED, unknown)
        assertEquals(0, deleteCalls)
        assertEquals("corrupt", marker.readText())

        assertTrue(marker.delete())
        val missing = KeelWebViewDiskScrub.scrub(
            dataDir = dataDir,
            deleteWebView = { deleteCalls++ },
        )
        assertEquals(KeelWebViewDiskScrubOutcome.SKIPPED, missing)
        assertEquals(0, deleteCalls)
        assertTrue(successSentinel.exists())
    }

    @Test
    fun webViewSymlinkIsNotFollowedOrReportedAsDeleted() {
        writeMarker(KeelWebViewDiskState.REQUIRED)
        val target = File(dataDir, "outside-webview-target").apply { mkdirs() }
        val sentinel = File(target, "sentinel").apply { writeText("synthetic") }
        Files.createSymbolicLink(webViewDir.toPath(), target.toPath())

        val outcome = KeelWebViewDiskScrub.scrub(dataDir)

        assertEquals(KeelWebViewDiskScrubOutcome.FAILED, outcome)
        assertTrue(pathExists(webViewDir))
        assertTrue(sentinel.exists())
        assertEquals(KeelWebViewDiskState.FAILED, KeelWebViewDiskScrub.readState(marker))
    }

    @Test
    fun requiredAndFailedScrubNewLiveVaultAndKeepRegularKeystore() {
        for (state in listOf(KeelWebViewDiskState.REQUIRED, KeelWebViewDiskState.FAILED)) {
            val dir = temporaryFolder.newFolder("live-${state.name.lowercase()}")
            val marker = File(dir, KeelWebViewDiskScrub.MARKER_FILE)
            val keystore = File(dir, "keystore.v1").apply { writeText("new-vault") }
            val messagesDb = File(dir, "messages.db").apply { writeText("synthetic-db") }
            val messagesWal = File(dir, "messages.db-wal").apply { writeText("synthetic-wal") }
            val webView = File(dir, KeelWebViewDiskScrub.WEBVIEW_DIR)
            marker.writeText(state.wire)
            val sentinel = seedWebView(webView)

            val outcome = KeelWebViewDiskScrub.scrub(dir)

            assertEquals(state.name, KeelWebViewDiskScrubOutcome.SUCCESS, outcome)
            assertEquals(state.name, "new-vault", keystore.readText())
            assertEquals(state.name, "synthetic-db", messagesDb.readText())
            assertEquals(state.name, "synthetic-wal", messagesWal.readText())
            assertFalse(state.name, pathExists(webView))
            assertFalse(state.name, sentinel.exists())
            assertEquals(
                state.name,
                KeelWebViewDiskState.SUCCESS,
                KeelWebViewDiskScrub.readState(marker),
            )
        }
    }

    @Test
    fun armedWithLiveKeystoreNeverDeletesAndRequiredInvalidKeystoreBlocked() {
        writeMarker(KeelWebViewDiskState.ARMED)
        keystore.writeText("live-vault")
        val sentinel = seedWebView()

        val armedLive = KeelWebViewDiskScrub.scrub(dataDir)

        assertEquals(KeelWebViewDiskScrubOutcome.BLOCKED, armedLive)
        assertTrue(sentinel.exists())
        assertTrue(pathExists(webViewDir))
        assertEquals(KeelWebViewDiskState.ARMED, KeelWebViewDiskScrub.readState(marker))

        for (case in listOf("symlink", "directory")) {
            val dir = temporaryFolder.newFolder("required-invalid-$case")
            val caseMarker = File(dir, KeelWebViewDiskScrub.MARKER_FILE)
            val caseKeystore = File(dir, "keystore.v1")
            val caseWebView = File(dir, KeelWebViewDiskScrub.WEBVIEW_DIR)
            caseMarker.writeText(KeelWebViewDiskState.REQUIRED.wire)
            val caseSentinel = seedWebView(caseWebView)
            when (case) {
                "symlink" -> {
                    val target = File(dir, "keystore-target").apply { writeText("vault") }
                    Files.createSymbolicLink(caseKeystore.toPath(), target.toPath())
                }
                "directory" -> assertTrue(caseKeystore.mkdir())
            }
            val outcome = KeelWebViewDiskScrub.scrub(dir)
            assertEquals(case, KeelWebViewDiskScrubOutcome.BLOCKED, outcome)
            assertTrue(case, caseSentinel.exists())
            assertEquals(
                case,
                KeelWebViewDiskState.REQUIRED,
                KeelWebViewDiskScrub.readState(caseMarker),
            )
        }

        val unknown = KeelWebViewDiskScrub.scrub(
            dataDir = dataDir,
            probeKeystore = { KeelKeystoreState.UNKNOWN },
        )
        assertEquals(KeelWebViewDiskScrubOutcome.BLOCKED, unknown)
        assertTrue(sentinel.exists())
    }

    @Test
    fun emptyCorruptSymlinkAndDirectoryMarkersAreSkippedAndPreserved() {
        for (case in listOf("empty", "corrupt", "symlink", "directory")) {
            val dir = temporaryFolder.newFolder("marker-$case")
            val caseMarker = File(dir, KeelWebViewDiskScrub.MARKER_FILE)
            val caseWebView = File(dir, KeelWebViewDiskScrub.WEBVIEW_DIR)
            val sentinel = seedWebView(caseWebView)
            val target = File(dir, "marker-target").apply { writeText("required") }
            when (case) {
                "empty" -> caseMarker.writeText("")
                "corrupt" -> caseMarker.writeText("corrupt")
                "symlink" -> Files.createSymbolicLink(caseMarker.toPath(), target.toPath())
                "directory" -> assertTrue(caseMarker.mkdir())
            }
            var deleteCalls = 0
            val outcome = KeelWebViewDiskScrub.scrub(
                dataDir = dir,
                deleteWebView = { deleteCalls++ },
            )
            assertEquals(case, KeelWebViewDiskScrubOutcome.SKIPPED, outcome)
            assertEquals(case, 0, deleteCalls)
            assertTrue(case, sentinel.exists())
            when (case) {
                "empty" -> assertEquals("", caseMarker.readText())
                "corrupt" -> assertEquals("corrupt", caseMarker.readText())
                "symlink" -> {
                    assertTrue(Files.isSymbolicLink(caseMarker.toPath()))
                    assertEquals("required", target.readText())
                }
                "directory" -> assertTrue(caseMarker.isDirectory)
            }
        }
    }

    @Test
    fun parentDirectorySyncRunsAfterRenameAndFailureBlocksDelete() {
        writeMarker(KeelWebViewDiskState.REQUIRED)
        val sentinel = seedWebView()
        val synced = mutableListOf<File>()

        val failed = KeelWebViewDiskScrub.scrub(
            dataDir = dataDir,
            syncParent = { parent ->
                synced += parent
                false
            },
        )

        assertEquals(KeelWebViewDiskScrubOutcome.FAILED, failed)
        assertEquals(listOf(dataDir), synced)
        assertTrue(sentinel.exists())
        assertTrue(pathExists(webViewDir))
        assertEquals(KeelWebViewDiskState.REQUIRED, KeelWebViewDiskScrub.readState(marker))
        assertTrue(tempFiles().isEmpty())

        val syncedAgain = mutableListOf<File>()
        assertTrue(
            KeelWebViewDiskScrub.persistState(marker, KeelWebViewDiskState.REQUIRED) { parent ->
                syncedAgain += parent
                true
            },
        )
        assertEquals(listOf(dataDir), syncedAgain)
        assertTrue(KeelWebViewDiskScrub.persistState(marker, KeelWebViewDiskState.REQUIRED))
    }

    private fun writeMarker(state: KeelWebViewDiskState) {
        marker.writeText(state.wire)
    }

    private fun seedWebView(root: File = webViewDir): File {
        val storage = File(root, "Local Storage/leveldb").apply { mkdirs() }
        return File(storage, "synthetic.ldb").apply { writeText("synthetic") }
    }

    private fun pathExists(path: File): Boolean =
        try {
            Files.readAttributes(
                path.toPath(),
                java.nio.file.attribute.BasicFileAttributes::class.java,
                LinkOption.NOFOLLOW_LINKS,
            )
            true
        } catch (_: java.nio.file.NoSuchFileException) {
            false
        }

    private fun tempFiles(): Array<File> =
        dataDir.listFiles { file -> file.name.startsWith(".webview-disk-scrub-") }
            ?: emptyArray()
}
