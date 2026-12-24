package com.huaxia.keel

import java.io.File
import java.nio.channels.FileChannel
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.atomic.AtomicLong

internal enum class KeelWebViewDiskState(val wire: String) {
    ARMED("armed"),
    REQUIRED("required"),
    FAILED("required failed"),
    SUCCESS("required success"),
}

internal enum class KeelKeystoreState {
    DESTROYED,
    LIVE,
    INVALID,
    UNKNOWN,
}

internal enum class KeelWebViewDiskScrubOutcome {
    SUCCESS,
    SKIPPED,
    BLOCKED,
    FAILED,
}

/**
 * Physical WebView-directory removal. This runs before Tauri/Wry creates a
 * WebView; the JavaScript storage clear is only a logical clear and does not
 * remove old LevelDB bytes.
 */
internal object KeelWebViewDiskScrub {
    const val MARKER_FILE = "webview-disk-scrub.v1"
    const val WEBVIEW_DIR = "app_webview"
    private const val KEYSTORE_FILE = "keystore.v1"
    private val tempSequence = AtomicLong(0)

    fun run(dataDir: File): KeelWebViewDiskScrubOutcome =
        try {
            scrub(dataDir)
        } catch (_: Exception) {
            KeelWebViewDiskScrubOutcome.FAILED
        }

    internal fun scrub(
        dataDir: File,
        syncParent: (File) -> Boolean = ::fsyncParentDirectory,
        probeKeystore: (File) -> KeelKeystoreState = ::probeKeystore,
        persist: (File, KeelWebViewDiskState) -> Boolean = { file, state ->
            persistState(file, state, syncParent)
        },
        deleteWebView: (File) -> Unit = ::deleteWebViewDirectory,
    ): KeelWebViewDiskScrubOutcome {
        val marker = File(dataDir, MARKER_FILE)
        val state = readState(marker) ?: return KeelWebViewDiskScrubOutcome.SKIPPED
        if (state == KeelWebViewDiskState.SUCCESS) {
            return KeelWebViewDiskScrubOutcome.SKIPPED
        }
        val webViewDir = File(dataDir, WEBVIEW_DIR)
        val keystoreState = probeKeystore(File(dataDir, KEYSTORE_FILE))
        if (state == KeelWebViewDiskState.ARMED) {
            if (keystoreState != KeelKeystoreState.DESTROYED) {
                return KeelWebViewDiskScrubOutcome.BLOCKED
            }
        } else if (keystoreState == KeelKeystoreState.INVALID ||
            keystoreState == KeelKeystoreState.UNKNOWN
        ) {
            // Required/required failed may outlive the old keystore when a new
            // vault was created in the same process, but an uncertain
            // keystore still forbids deleting WebView data. Accepted
            // limitation: this cold-start scrub may reset the new vault's
            // non-sensitive WebView UI prefs; keystore/DB/messages are never
            // touched here.
            return KeelWebViewDiskScrubOutcome.BLOCKED
        }
        // Armed becomes required only after the destroyed-keystore check. A
        // failed atomic transition leaves the old state and forbids deletion.
        if (!persist(marker, KeelWebViewDiskState.REQUIRED)) {
            return KeelWebViewDiskScrubOutcome.FAILED
        }
        try {
            deleteWebView(webViewDir)
        } catch (_: Exception) {
            // The post-delete path check below is authoritative.
        }
        if (!isAbsent(webViewDir)) {
            persist(marker, KeelWebViewDiskState.FAILED)
            return KeelWebViewDiskScrubOutcome.FAILED
        }
        if (!persist(marker, KeelWebViewDiskState.SUCCESS)) {
            return KeelWebViewDiskScrubOutcome.FAILED
        }
        return KeelWebViewDiskScrubOutcome.SUCCESS
    }

    internal fun readState(marker: File): KeelWebViewDiskState? {
        return try {
            val attrs = Files.readAttributes(
                marker.toPath(),
                BasicFileAttributes::class.java,
                LinkOption.NOFOLLOW_LINKS,
            )
            if (!attrs.isRegularFile || attrs.isSymbolicLink) {
                return null
            }
            when (Files.readAllBytes(marker.toPath()).decodeToString().trim()) {
                KeelWebViewDiskState.ARMED.wire -> KeelWebViewDiskState.ARMED
                KeelWebViewDiskState.REQUIRED.wire -> KeelWebViewDiskState.REQUIRED
                KeelWebViewDiskState.FAILED.wire -> KeelWebViewDiskState.FAILED
                KeelWebViewDiskState.SUCCESS.wire -> KeelWebViewDiskState.SUCCESS
                else -> null
            }
        } catch (_: NoSuchFileException) {
            null
        } catch (_: Exception) {
            null
        }
    }

    internal fun probeKeystore(keystore: File): KeelKeystoreState {
        return try {
            val attrs = Files.readAttributes(
                keystore.toPath(),
                BasicFileAttributes::class.java,
                LinkOption.NOFOLLOW_LINKS,
            )
            if (attrs.isSymbolicLink || attrs.isDirectory || !attrs.isRegularFile) {
                KeelKeystoreState.INVALID
            } else if (attrs.size() == 0L) {
                KeelKeystoreState.DESTROYED
            } else {
                KeelKeystoreState.LIVE
            }
        } catch (_: NoSuchFileException) {
            KeelKeystoreState.DESTROYED
        } catch (_: Exception) {
            KeelKeystoreState.UNKNOWN
        }
    }

    internal fun persistState(
        marker: File,
        state: KeelWebViewDiskState,
        syncParent: (File) -> Boolean = ::fsyncParentDirectory,
    ): Boolean {
        val parent = marker.parentFile ?: return false
        if (!parent.isDirectory) return false
        val tmp = File(
            parent,
            ".webview-disk-scrub-${System.nanoTime()}-${tempSequence.incrementAndGet()}.tmp",
        )
        return try {
            Files.createFile(
                tmp.toPath(),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")),
            )
            tmp.outputStream().use { output ->
                output.write(state.wire.toByteArray(Charsets.UTF_8))
                output.fd.sync()
            }
            try {
                Files.move(
                    tmp.toPath(),
                    marker.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                tmp.delete()
                return false
            }
            syncParent(parent)
        } catch (_: Exception) {
            tmp.delete()
            false
        }
    }

    private fun fsyncParentDirectory(parent: File): Boolean {
        return try {
            FileChannel.open(parent.toPath(), StandardOpenOption.READ).use { channel ->
                channel.force(true)
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun isAbsent(path: File): Boolean {
        return try {
            Files.readAttributes(
                path.toPath(),
                BasicFileAttributes::class.java,
                LinkOption.NOFOLLOW_LINKS,
            )
            false
        } catch (_: NoSuchFileException) {
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun deleteWebViewDirectory(root: File) {
        val attrs = try {
            Files.readAttributes(
                root.toPath(),
                BasicFileAttributes::class.java,
                LinkOption.NOFOLLOW_LINKS,
            )
        } catch (_: NoSuchFileException) {
            return
        }
        // Never follow a symlink or delete an unexpected non-directory target.
        if (attrs.isSymbolicLink || !attrs.isDirectory) {
            return
        }
        Files.walkFileTree(root.toPath(), object : java.nio.file.SimpleFileVisitor<java.nio.file.Path>() {
            override fun visitFile(
                file: java.nio.file.Path,
                attrs: BasicFileAttributes,
            ): java.nio.file.FileVisitResult {
                Files.deleteIfExists(file)
                return java.nio.file.FileVisitResult.CONTINUE
            }

            override fun postVisitDirectory(
                dir: java.nio.file.Path,
                error: java.io.IOException?,
            ): java.nio.file.FileVisitResult {
                if (error != null) throw error
                Files.deleteIfExists(dir)
                return java.nio.file.FileVisitResult.CONTINUE
            }
        })
    }
}
