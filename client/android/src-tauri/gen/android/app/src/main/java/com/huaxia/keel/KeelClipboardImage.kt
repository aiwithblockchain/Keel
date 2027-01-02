package com.huaxia.keel

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files

internal const val CLIPBOARD_STAGING_DIR_NAME = "clipboard-staging"
internal const val CLIPBOARD_IMAGE_MAX_BYTES = 10 * 1024 * 1024
internal const val CLIPBOARD_IMAGE_LABEL = "Keel image"

private val PNG_SIGNATURE = byteArrayOf(
    0x89.toByte(),
    0x50,
    0x4E,
    0x47,
    0x0D,
    0x0A,
    0x1A,
    0x0A,
)
private val JPEG_SIGNATURE = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte())

internal fun clipboardImageFileName(mime: String?): String? =
    when (mime) {
        "image/jpeg" -> "keel-clip.jpg"
        "image/png" -> "keel-clip.png"
        else -> null
    }

/** Defense in depth for the Rust-side size/mime/magic checks. */
internal fun clipboardImageBytesValid(mime: String?, bytes: ByteArray?): Boolean {
    if (mime == null || bytes == null) return false
    if (bytes.isEmpty() || bytes.size > CLIPBOARD_IMAGE_MAX_BYTES) return false
    val signature = when (mime) {
        "image/jpeg" -> JPEG_SIGNATURE
        "image/png" -> PNG_SIGNATURE
        else -> return false
    }
    if (bytes.size < signature.size) return false
    for (index in signature.indices) {
        if (bytes[index] != signature[index]) return false
    }
    return true
}

/**
 * Resolves the single staging target `filesDir/clipboard-staging/keel-clip.*`.
 * Every failure (symlinked directory/target or a canonical path outside the
 * app files dir) answers null so the caller fails closed.
 */
internal fun clipboardImageStagingTarget(filesDir: File?, mime: String?): File? {
    if (filesDir == null) return null
    val name = clipboardImageFileName(mime) ?: return null
    return try {
        val base = filesDir.canonicalFile
        val dir = File(base, CLIPBOARD_STAGING_DIR_NAME)
        if (Files.isSymbolicLink(dir.toPath())) return null
        if (dir.exists() && !dir.isDirectory) return null
        val canonicalDir = dir.canonicalFile
        if (canonicalDir.parentFile != base) return null
        val target = File(canonicalDir, name)
        if (Files.isSymbolicLink(target.toPath())) return null
        if (target.canonicalFile.parentFile != canonicalDir) return null
        target
    } catch (_: Throwable) {
        null
    }
}

/**
 * Copies an already validated image into the system clipboard as a
 * FileProvider content URI backed by `filesDir/clipboard-staging/keel-clip.*`.
 * The previous staging copy is cleared before every write; any failure
 * deletes the partial file and answers false without logging paths or
 * image data. `EXTRA_IS_SENSITIVE` is intentionally not set so the paste
 * preview can show the copied image.
 */
object KeelClipboardImage {
    @JvmStatic
    fun writeImage(context: Context, bytes: ByteArray?, mime: String?): Boolean {
        if (bytes == null || !clipboardImageBytesValid(mime, bytes)) return false
        val filesDir = try {
            context.filesDir
        } catch (_: Throwable) {
            null
        }
        val target = clipboardImageStagingTarget(filesDir, mime) ?: return false
        val stagingDir = target.parentFile ?: return false
        val base = try {
            filesDir?.canonicalFile ?: return false
        } catch (_: Throwable) {
            return false
        }
        val cleared = try {
            if (!stagingDir.exists() && !stagingDir.mkdirs()) return false
            if (Files.isSymbolicLink(stagingDir.toPath()) || !stagingDir.isDirectory) {
                return false
            }
            val canonicalDir = stagingDir.canonicalFile
            if (canonicalDir.parentFile != base) return false
            val oldEntries = canonicalDir.listFiles() ?: return false
            var ok = true
            for (entry in oldEntries) {
                // delete() removes a symlink entry itself without following it.
                if (!entry.delete()) {
                    ok = false
                    break
                }
            }
            ok
        } catch (_: Throwable) {
            false
        }
        if (!cleared) return false
        val finalTarget = clipboardImageStagingTarget(filesDir, mime) ?: return false
        val temp = File(finalTarget.parentFile, finalTarget.name + ".tmp")
        val staged = try {
            FileOutputStream(temp).use { out ->
                out.write(bytes)
                out.flush()
                out.fd.sync()
            }
            if (temp.length() != bytes.size.toLong()) {
                temp.delete()
                false
            } else if (!temp.renameTo(finalTarget)) {
                temp.delete()
                false
            } else {
                finalTarget.isFile && finalTarget.length() == bytes.size.toLong()
            }
        } catch (_: Throwable) {
            temp.delete()
            false
        }
        if (!staged) {
            finalTarget.delete()
            return false
        }
        return try {
            val uri = FileProvider.getUriForFile(
                context,
                context.packageName + ".fileprovider",
                finalTarget,
            )
            val clip = ClipData.newUri(context.contentResolver, CLIPBOARD_IMAGE_LABEL, uri)
            val manager =
                context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            if (manager == null) {
                finalTarget.delete()
                return false
            }
            manager.setPrimaryClip(clip)
            true
        } catch (_: Throwable) {
            try {
                finalTarget.delete()
            } catch (_: Throwable) {
                // Best effort: never leave a half-staged copy behind.
            }
            false
        }
    }
}
