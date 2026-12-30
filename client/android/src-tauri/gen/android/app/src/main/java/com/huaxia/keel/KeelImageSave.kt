package com.huaxia.keel

import android.content.ContentValues
import android.content.Context
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import java.io.IOException

/**
 * Saves the shared UI's QR PNG into the system photo library.
 *
 * The caller (Rust) has already sanitized the file name and validated the
 * payload; this side still fails closed on malformed base64, non-PNG bytes or
 * any MediaStore error, deleting the pending row instead of leaving a broken
 * entry behind. minSdk 30 means scoped storage applies, so no storage
 * permission is requested.
 */
object KeelImageSave {
    private const val ALBUM_DIR = "Keel"
    private const val DEFAULT_NAME = "keel-qr.png"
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

    @JvmStatic
    fun savePng(context: Context, base64: String, fileName: String): Boolean {
        if (base64.isEmpty()) {
            return false
        }
        val bytes = try {
            Base64.decode(base64, Base64.DEFAULT)
        } catch (_: IllegalArgumentException) {
            return false
        }
        if (!hasPngSignature(bytes)) {
            return false
        }
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, sanitizeName(fileName))
            put(MediaStore.Images.Media.MIME_TYPE, "image/png")
            put(
                MediaStore.Images.Media.RELATIVE_PATH,
                Environment.DIRECTORY_PICTURES + "/" + ALBUM_DIR,
            )
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }
        val resolver = context.contentResolver
        val uri = try {
            resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
        } catch (_: Throwable) {
            null
        } ?: return false
        return try {
            resolver.openOutputStream(uri)?.use { stream ->
                stream.write(bytes)
            } ?: throw IOException("no output stream")
            val done = ContentValues().apply {
                put(MediaStore.Images.Media.IS_PENDING, 0)
            }
            resolver.update(uri, done, null, null)
            true
        } catch (_: Throwable) {
            try {
                resolver.delete(uri, null, null)
            } catch (_: Throwable) {
                // Best effort: the pending row is hidden from galleries anyway.
            }
            false
        }
    }

    @JvmStatic
    fun sanitizeName(raw: String): String {
        val base = raw.substringAfterLast('/').substringAfterLast('\\')
        val cleaned = buildString {
            for (ch in base) {
                if (
                    (ch in 'a'..'z') ||
                    (ch in 'A'..'Z') ||
                    (ch in '0'..'9') ||
                    ch == '.' ||
                    ch == '_' ||
                    ch == '-'
                ) {
                    append(ch)
                } else {
                    append('_')
                }
            }
        }.trim('.', '_', '-')
        val stem = if (cleaned.endsWith(".png", ignoreCase = true)) {
            cleaned.dropLast(4)
        } else {
            cleaned
        }.trim('.', '_', '-')
        if (stem.isEmpty()) {
            return DEFAULT_NAME
        }
        return stem.take(64) + ".png"
    }

    private fun hasPngSignature(bytes: ByteArray): Boolean {
        if (bytes.size < PNG_SIGNATURE.size) {
            return false
        }
        for (index in PNG_SIGNATURE.indices) {
            if (bytes[index] != PNG_SIGNATURE[index]) {
                return false
            }
        }
        return true
    }
}
