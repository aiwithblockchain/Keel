package com.huaxia.keel

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.media.ExifInterface
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.MediaStore
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Media basics for the shell: system picker/camera, AAC recording and JPEG
 * conversion. Every entry point answers a `\u001f`-separated status string so
 * the Rust side can decode it without a shared serde model.
 *
 * Files live under `dataDir/media-tmp/shell` (app-private), split into
 * `drafts/` (picker/camera/recorder/transcode inputs, cleared by the UI) and
 * `received/` (decrypted receive-side files handed to the UI, cleared only on
 * lock/logout/exit). The shared root is split: the core owns
 * `media-tmp/kernel` and the shell never reads or clears it; this class only
 * ever touches its own `shell` subtree. Draft writes are two-phase: the Rust
 * adopt helper creates a `drafts/stage-<unique>.part` file, this class writes
 * the bytes into the path it was given, and Rust renames it to the final name
 * under the storage fence — this class never names or deletes staging files.
 * The camera app writes to `filesDir/camera-staging` through FileProvider;
 * `mediaImport` copies that placeholder into staging and deletes it. Nothing
 * here uploads or sends; the messaging flow wires in later.
 */
object KeelMedia {
    private const val SEP = "\u001f"
    private const val MEDIA_ROOT = "media-tmp"
    private const val SHELL_DIR = "shell"
    private const val DRAFTS_DIR = "drafts"
    private const val RECEIVED_DIR = "received"
    private const val PICK_TIMEOUT_MS = 180_000L
    private const val MAX_PICK_IMAGES = 9
    private const val MAX_RECORD_MS = 60_000
    private const val PREVIEW_MAX_EDGE = 320
    private const val JPEG_MAX_EDGE = 1600
    private const val JPEG_QUALITY = 80

    private val recordingLock = Any()

    /** One picker/camera launch at a time; WryActivity has a single result slot. */
    private val pickInFlight = AtomicBoolean(false)

    @Volatile
    private var recorder: MediaRecorder? = null

    /** True from the start of a start call (permission wait included) until it settles. */
    @Volatile
    private var starting = false

    /** Bumped by cancel; a start that finishes late sees the change and cleans up. */
    @Volatile
    private var cancelGeneration = 0

    @Volatile
    private var recordFile: File? = null

    @Volatile
    private var recordStartedAt = 0L

    /** Encoded result when the recorder stopped itself at the 60 s limit. */
    @Volatile
    private var autoStopResult: String? = null

    private enum class ImageFormat(val mime: String) {
        JPEG("image/jpeg"),
        PNG("image/png"),
        WEBP("image/webp"),
    }

    private class LaunchOutcome(val resultCode: Int, val data: Intent?)

    private sealed class LaunchResult {
        class Settled(val outcome: LaunchOutcome) : LaunchResult()
        object Failed : LaunchResult()
        object TimedOut : LaunchResult()
    }

    // The kernel owns the media root (`<dataDir>/media-tmp`); the shell owns
    // only its `shell/` subtree so kernel prepare/clear scopes never meet
    // shell files. `drafts` holds upload inputs; `received` holds files the
    // shell adopted from a kernel download for display.
    private fun shellDir(context: Context): File =
        File(File(context.getDataDir(), MEDIA_ROOT), SHELL_DIR).apply { mkdirs() }

    private fun tempDir(context: Context): File =
        File(shellDir(context), DRAFTS_DIR).apply { mkdirs() }

    private fun receivedDir(context: Context): File =
        File(shellDir(context), RECEIVED_DIR).apply { mkdirs() }

    private fun join(vararg fields: String): String = fields.joinToString(SEP.toString())

    // ---- picker / camera -------------------------------------------------

    /**
     * Launches the picker or camera and answers `OK<SEP>reference`: a content
     * URI for the library, or the absolute path of the camera placeholder (or
     * its thumbnail fallback) under `filesDir/camera-staging`. The shell copies
     * the reference into its staging file afterwards (`mediaImport`), so this
     * call never writes a draft.
     */
    @JvmStatic
    fun mediaPickImage(context: Context, source: String): String {
        val activity = KeelPlatform.activity() ?: return "ERROR"
        if (!pickInFlight.compareAndSet(false, true)) {
            return "ERROR"
        }
        val result = try {
            when (source) {
                "camera" -> {
                    // CAMERA is declared, so ACTION_IMAGE_CAPTURE throws a
                    // SecurityException without the grant.
                    val state = KeelPlatform.requestCameraPermission()
                    cameraPickResult(state) { captureImage(context, activity) }
                }
                "library" -> pickFromLibrary(activity)
                else -> "ERROR"
            }
        } catch (_: Throwable) {
            "ERROR"
        } finally {
            pickInFlight.set(false)
        }
        return result
    }

    /**
     * Multi-select library picker (problem 14). `mediaPickImage` stays the
     * single/camera path. Answers `OK<SEP>count<SEP>` followed by one content
     * URI per pick in selection order, or `CANCEL`; the shell imports each URI
     * into its own staging file. Picks beyond the ninth are dropped.
     */
    @JvmStatic
    fun mediaPickImages(context: Context, source: String): String {
        if (source != "library") return "INVALID"
        val activity = KeelPlatform.activity() ?: return "ERROR"
        if (!pickInFlight.compareAndSet(false, true)) {
            return "ERROR"
        }
        val result = try {
            val attempts = multiPickAttempts()
            var encoded = "ERROR"
            for (intent in attempts) {
                when (val launched = launch(activity, intent)) {
                    is LaunchResult.Failed -> continue
                    is LaunchResult.TimedOut -> {
                        encoded = "ERROR"
                        break
                    }
                    is LaunchResult.Settled -> {
                        encoded =
                            if (launched.outcome.resultCode != Activity.RESULT_OK) {
                                "CANCEL"
                            } else {
                                pickedReferences(launched.outcome.data)
                            }
                        break
                    }
                }
            }
            encoded
        } catch (_: Throwable) {
            "ERROR"
        } finally {
            pickInFlight.set(false)
        }
        return result
    }

    private fun multiPickAttempts(): List<Intent> =
        multiPickPlan(Build.VERSION.SDK_INT).map { attempt ->
            Intent(attempt.action).apply {
                setType("image/*")
                if (attempt.action == MediaStore.ACTION_PICK_IMAGES) {
                    // The photo picker's filter has no OPENABLE category, so
                    // adding it here would make the intent unresolvable. The
                    // extra is a ceiling; the shell truncates again in case an
                    // OEM ignores it.
                    putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MAX_PICK_IMAGES)
                } else {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    if (attempt.allowMultiple) {
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                }
            }
        }

    /** `OK<SEP>count<SEP>[uri]*`; the shell imports each URI into staging. */
    private fun pickedReferences(data: Intent?): String {
        val uris = ArrayList<Uri>()
        val clip = data?.clipData
        if (clip != null) {
            for (index in 0 until clip.itemCount) {
                if (uris.size >= MAX_PICK_IMAGES) break
                clip.getItemAt(index)?.uri?.let { uris.add(it) }
            }
        } else {
            data?.data?.let { uris.add(it) }
        }
        if (uris.isEmpty()) return "ERROR"
        val encoded = uris.map { it.toString() }
        return join("OK", encoded.size.toString(), *encoded.toTypedArray())
    }

    private fun pickFromLibrary(activity: Activity): String {
        val attempts = ArrayList<Intent>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            attempts.add(Intent(MediaStore.ACTION_PICK_IMAGES).setType("image/*"))
        }
        attempts.add(
            Intent(Intent.ACTION_PICK, MediaStore.Images.Media.EXTERNAL_CONTENT_URI)
                .setType("image/*"),
        )
        attempts.add(
            Intent(Intent.ACTION_GET_CONTENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("image/*"),
        )
        for (intent in attempts) {
            when (val launched = launch(activity, intent)) {
                is LaunchResult.Failed -> continue
                is LaunchResult.TimedOut -> return "ERROR"
                is LaunchResult.Settled -> {
                    if (launched.outcome.resultCode != Activity.RESULT_OK) return "CANCEL"
                    val uri = launched.outcome.data?.data ?: return "ERROR"
                    return join("OK", uri.toString())
                }
            }
        }
        return "ERROR"
    }

    // The camera writes through FileProvider only; `filesDir/camera-staging`
    // is that mapped placeholder dir. `mediaImport` copies the placeholder into
    // the shell staging files and deletes it, and every cleanup path clears
    // this dir, so only the capture itself ever stages under filesDir.
    private fun cameraStagingDir(context: Context): File =
        File(context.filesDir, "camera-staging").apply { mkdirs() }

    private fun captureImage(context: Context, activity: Activity): String {
        val placeholder = File(cameraStagingDir(context), "capture-${UUID.randomUUID()}.jpg")
        val uri = try {
            FileProvider.getUriForFile(context, context.packageName + ".fileprovider", placeholder)
        } catch (_: Throwable) {
            placeholder.delete()
            return "ERROR"
        }
        val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
            putExtra(MediaStore.EXTRA_OUTPUT, uri)
            // Some camera apps only honour the clip-data grant, not EXTRA_OUTPUT.
            clipData = ClipData.newRawUri("capture", uri)
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val outcome = launch(activity, intent)
        if (outcome !is LaunchResult.Settled) {
            placeholder.delete()
            return "ERROR"
        }
        if (outcome.outcome.resultCode != Activity.RESULT_OK) {
            placeholder.delete()
            return "CANCEL"
        }
        if (placeholder.length() > 0L) {
            // mediaImport copies this placeholder into the staging files and
            // then deletes it; the capture itself never lands in drafts.
            return join("OK", placeholder.absolutePath)
        }
        // A camera app ignored EXTRA_OUTPUT and returned a thumbnail instead.
        val thumb = outcome.outcome.data?.extras?.get("data") as? Bitmap
        placeholder.delete()
        if (thumb == null) return "ERROR"
        val saved = File(cameraStagingDir(context), "capture-thumb-${UUID.randomUUID()}.jpg")
        val written = try {
            FileOutputStream(saved).use { out ->
                thumb.compress(Bitmap.CompressFormat.JPEG, 90, out)
            }
        } catch (_: Throwable) {
            false
        } finally {
            thumb.recycle()
        }
        if (!written) {
            saved.delete()
            return "ERROR"
        }
        return join("OK", saved.absolutePath)
    }

    /** Blocks the worker thread until the picker/camera activity settles. */
    private fun launch(activity: Activity, intent: Intent): LaunchResult {
        val wry = activity as? WryActivity ?: return LaunchResult.Failed
        val latch = CountDownLatch(1)
        val holder = arrayOfNulls<LaunchOutcome>(1)
        var failed = false
        activity.runOnUiThread {
            try {
                wry.launchActivityForResult(intent) { result ->
                    holder[0] = result?.let { LaunchOutcome(it.resultCode, it.data) }
                    latch.countDown()
                }
            } catch (_: Throwable) {
                failed = true
                latch.countDown()
            }
        }
        if (!latch.await(PICK_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            return LaunchResult.TimedOut
        }
        if (failed) return LaunchResult.Failed
        val settled = holder[0] ?: return LaunchResult.Failed
        return LaunchResult.Settled(settled)
    }

    /**
     * Copies one picked reference into the two staging files the Rust adopt
     * helper created. `reference` is a content/file URI or an absolute path
     * (the camera placeholder or its thumbnail); a camera placeholder is
     * deleted once read. Answers `OK<SEP>mime<SEP>w<SEP>h`, `FORMAT`, or
     * `ERROR`. Staging files themselves are only removed by the adopt helper.
     */
    @JvmStatic
    fun mediaImport(
        context: Context,
        reference: String,
        stagedMain: String,
        stagedPreview: String,
    ): String {
        val placeholder = File(reference)
        val isPlaceholder = try {
            placeholder.canonicalPath
                .startsWith(cameraStagingDir(context).canonicalPath + File.separator)
        } catch (_: Throwable) {
            false
        }
        val copied = try {
            openReference(context, reference)?.use { input ->
                File(stagedMain).outputStream().use { output -> input.copyTo(output) }
            } != null
        } catch (_: Throwable) {
            false
        } finally {
            if (isPlaceholder) placeholder.delete()
        }
        val staged = File(stagedMain)
        if (!copied || staged.length() == 0L) return "ERROR"
        val format = sniff(staged) ?: return "FORMAT"
        return describeStaged(staged, File(stagedPreview), format.mime)
    }

    private fun openReference(context: Context, reference: String): InputStream? {
        if (reference.startsWith("content://") || reference.startsWith("file://")) {
            return try {
                context.contentResolver.openInputStream(Uri.parse(reference))
            } catch (_: Throwable) {
                null
            }
        }
        val file = File(reference)
        if (!file.isFile) return null
        return try {
            file.inputStream()
        } catch (_: Throwable) {
            null
        }
    }

    private fun sniff(file: File): ImageFormat? {
        val header = ByteArray(12)
        val read = try {
            file.inputStream().use { it.read(header) }
        } catch (_: Throwable) {
            -1
        }
        if (read >= 3 && header[0] == 0xFF.toByte() && header[1] == 0xD8.toByte()) {
            return ImageFormat.JPEG
        }
        if (read >= 8 &&
            header[0] == 0x89.toByte() &&
            header[1] == 'P'.code.toByte() &&
            header[2] == 'N'.code.toByte() &&
            header[3] == 'G'.code.toByte()
        ) {
            return ImageFormat.PNG
        }
        if (read >= 12 &&
            header[0] == 'R'.code.toByte() && header[1] == 'I'.code.toByte() &&
            header[2] == 'F'.code.toByte() && header[3] == 'F'.code.toByte() &&
            header[8] == 'W'.code.toByte() && header[9] == 'E'.code.toByte() &&
            header[10] == 'B'.code.toByte() && header[11] == 'P'.code.toByte()
        ) {
            return ImageFormat.WEBP
        }
        return null
    }

    /** Renders the preview into its staging file; answers `OK|mime|w|h`. */
    private fun describeStaged(file: File, preview: File, mime: String): String {
        return try {
            val size = dimensions(file) ?: error("undecodable image")
            if (!writeScaledJpeg(file, preview, PREVIEW_MAX_EDGE)) {
                error("preview failed")
            }
            join("OK", mime, size.first.toString(), size.second.toString())
        } catch (_: Throwable) {
            // The staging files are removed by the Rust adopt helper, which
            // fails the command when this answer is FORMAT.
            "FORMAT"
        }
    }

    // ---- image conversion ------------------------------------------------

    @JvmStatic
    fun mediaImageToJpeg(context: Context, path: String, staged: String): String {
        val source = try {
            File(path).canonicalFile
        } catch (_: Throwable) {
            return "INVALID"
        }
        val root = try {
            tempDir(context).canonicalPath + File.separator
        } catch (_: Throwable) {
            return "INVALID"
        }
        // The bridge only converts files it created inside the drafts dir; a
        // caller-supplied path must not reach arbitrary storage.
        if (!source.isFile || !source.canonicalPath.startsWith(root)) return "INVALID"
        val target = File(staged)
        if (!writeScaledJpeg(source, target, JPEG_MAX_EDGE)) {
            return "FORMAT"
        }
        val size = dimensions(target) ?: return "FORMAT"
        return join(
            "OK",
            size.first.toString(),
            size.second.toString(),
            target.length().toString(),
        )
    }

    private fun writeScaledJpeg(source: File, target: File, maxEdge: Int): Boolean {
        // BitmapFactory can throw on malformed input or OOM; the caller decides
        // whether the source file is deleted.
        val bitmap = try {
            decodeScaled(source, maxEdge)
        } catch (_: Throwable) {
            null
        } ?: return false
        return try {
            // JPEG has no alpha channel; a transparent pixel must become white.
            val flattened = Bitmap.createBitmap(bitmap.width, bitmap.height, Bitmap.Config.ARGB_8888)
            Canvas(flattened).apply {
                drawColor(Color.WHITE)
                drawBitmap(bitmap, 0f, 0f, null)
            }
            val written = try {
                FileOutputStream(target).use { out ->
                    flattened.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
                }
            } catch (_: Throwable) {
                false
            }
            flattened.recycle()
            written
        } catch (_: Throwable) {
            false
        } finally {
            bitmap.recycle()
        }
    }

    private fun decodeScaled(file: File, maxEdge: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        val options = BitmapFactory.Options().apply {
            inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight, maxEdge)
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        var bitmap = BitmapFactory.decodeFile(file.absolutePath, options) ?: return null
        val rotation = exifOrientation(file)
        if (rotation != 0) {
            val matrix = Matrix().apply { postRotate(rotation.toFloat()) }
            val rotated =
                Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
            if (rotated != bitmap) bitmap.recycle()
            bitmap = rotated
        }
        val longEdge = max(bitmap.width, bitmap.height)
        if (longEdge > maxEdge && longEdge > 0) {
            val scale = maxEdge.toFloat() / longEdge
            val scaled = Bitmap.createScaledBitmap(
                bitmap,
                max(1, (bitmap.width * scale).roundToInt()),
                max(1, (bitmap.height * scale).roundToInt()),
                true,
            )
            if (scaled != bitmap) bitmap.recycle()
            bitmap = scaled
        }
        return bitmap
    }

    private fun sampleSize(width: Int, height: Int, maxEdge: Int): Int {
        var sample = 1
        while (max(width, height) / (sample * 2) >= maxEdge) {
            sample *= 2
        }
        return sample
    }

    private fun dimensions(file: File): Pair<Int, Int>? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        val rotation = exifOrientation(file)
        return if (rotation == 90 || rotation == 270) {
            bounds.outHeight to bounds.outWidth
        } else {
            bounds.outWidth to bounds.outHeight
        }
    }

    @Suppress("DEPRECATION")
    private fun exifOrientation(file: File): Int {
        return try {
            val exif = ExifInterface(file.absolutePath)
            when (exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
                ExifInterface.ORIENTATION_ROTATE_90 -> 90
                ExifInterface.ORIENTATION_ROTATE_180 -> 180
                ExifInterface.ORIENTATION_ROTATE_270 -> 270
                else -> 0
            }
        } catch (_: Throwable) {
            0
        }
    }

    // ---- recording -------------------------------------------------------

    @JvmStatic
    @Suppress("DEPRECATION")
    fun mediaRecordStart(context: Context, staged: String): String {
        // Claim the recorder atomically; the permission wait counts as busy so
        // a second Start can never pass the check.
        val generation = synchronized(recordingLock) {
            if (recorder != null || starting) return "BUSY"
            starting = true
            cancelGeneration
        }
        try {
            return startInternal(generation, File(staged))
        } finally {
            synchronized(recordingLock) { starting = false }
        }
    }

    /** Writes the take into the staging file the Rust adopt helper created. */
    @Suppress("DEPRECATION")
    private fun startInternal(generation: Int, file: File): String {
        val activity = KeelPlatform.activity() ?: return "ERROR"
        when (ensureMicPermission(activity)) {
            "GRANTED" -> {}
            // The prompt could not run (another dialog owns the slot, or it
            // timed out); that is not a denial and must not read as one.
            "BUSY" -> return "BUSY"
            else -> return "DENIED"
        }
        clearAutoStop()
        // Drop any active voice route/focus/communication mode before the
        // recorder takes the audio path; idempotent, emits no suspended and
        // never touches KeelMedia's recorder state.
        releaseVoiceRouteForRecording()
        val created = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(activity)
            } else {
                MediaRecorder()
            }
        } catch (_: Throwable) {
            return "ERROR"
        }
        try {
            created.setAudioSource(MediaRecorder.AudioSource.MIC)
            created.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            created.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            created.setAudioEncodingBitRate(131_072)
            created.setAudioSamplingRate(44_100)
            created.setMaxDuration(MAX_RECORD_MS)
            created.setOutputFile(file.absolutePath)
            created.setOnInfoListener { _, what, _ ->
                if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) {
                    // The limit stopped the recorder for us; keep the clip so
                    // the UI's Stop call still returns a usable file.
                    autoStopResult = synchronized(recordingLock) { stopLocked() }
                }
            }
            created.prepare()
            created.start()
        } catch (_: Throwable) {
            try {
                created.release()
            } catch (_: Throwable) {
            }
            return "ERROR"
        }
        val cancelled = synchronized(recordingLock) {
            recorder = created
            recordFile = file
            recordStartedAt = SystemClock.elapsedRealtime()
            generation != cancelGeneration
        }
        if (cancelled) {
            // Cancel landed while the permission prompt or recorder setup was
            // still in flight; the take is dropped and the shell removes the
            // staging file.
            synchronized(recordingLock) { stopLocked() }
            return "IDLE"
        }
        return "OK"
    }

    @JvmStatic
    fun mediaRecordStop(): String {
        autoStopResult?.let { result ->
            autoStopResult = null
            return result
        }
        return synchronized(recordingLock) { stopLocked() } ?: "IDLE"
    }

    @JvmStatic
    fun mediaRecordCancel(): String {
        autoStopResult = null
        synchronized(recordingLock) {
            // Also invalidates a start that is still waiting on the permission
            // prompt; that call stops its recorder itself. The staging file is
            // removed by the shell, never here.
            cancelGeneration += 1
            val active = recorder
            recorder = null
            recordFile = null
            recordStartedAt = 0
            if (active != null) {
                try {
                    active.stop()
                } catch (_: Throwable) {
                }
                try {
                    active.release()
                } catch (_: Throwable) {
                }
            }
        }
        return "OK"
    }

    /** Stops and releases the active recorder, returning its encoded result. */
    private fun stopLocked(): String? {
        val active = recorder ?: return null
        val file = recordFile
        val elapsed = if (recordStartedAt > 0) SystemClock.elapsedRealtime() - recordStartedAt else 0
        recorder = null
        recordFile = null
        recordStartedAt = 0
        try {
            active.stop()
        } catch (_: Throwable) {
            // Too short (< ~1 s) or the encoder never produced a file: the UI
            // would discard it anyway; the shell removes the staging file.
            try {
                active.release()
            } catch (_: Throwable) {
            }
            return null
        }
        try {
            active.release()
        } catch (_: Throwable) {
        }
        if (file == null || !file.isFile || file.length() == 0L) {
            return null
        }
        val duration = elapsed.coerceIn(0, MAX_RECORD_MS.toLong())
        return join("OK", file.absolutePath, duration.toString(), file.length().toString())
    }

    private fun clearAutoStop() {
        autoStopResult = null
    }

    // ---- cleanup ---------------------------------------------------------

    /** Stops any recording and deletes every unfinished draft. */
    @JvmStatic
    fun mediaCleanup(context: Context): String {
        mediaRecordCancel()
        return join("OK", removeFiles(tempDir(context)).toString())
    }

    /**
     * Lock/exit/startup/fail-closed: drafts, received display copies, and the
     * camera placeholder files. The shell takes the storage write side before
     * calling this.
     */
    @JvmStatic
    fun mediaCleanupAll(context: Context): String {
        mediaRecordCancel()
        val removed =
            removeFiles(tempDir(context)) +
                removeFiles(receivedDir(context)) +
                removeFiles(cameraStagingDir(context))
        return join("OK", removed.toString())
    }

    /**
     * Explicit logout: received display copies and camera placeholders. Drafts
     * belong to the next session and are cleared only by lock/exit/startup.
     */
    @JvmStatic
    fun mediaCleanupReceived(context: Context): String {
        mediaRecordCancel()
        val removed =
            removeFiles(receivedDir(context)) + removeFiles(cameraStagingDir(context))
        return join("OK", removed.toString())
    }

    private fun removeFiles(dir: File): Int {
        var removed = 0
        dir.listFiles()?.forEach { entry ->
            if (entry.isFile && entry.delete()) removed += 1
        }
        return removed
    }

    /** "GRANTED", "DENIED", or "BUSY" when a prompt could not run. */
    private fun ensureMicPermission(activity: Activity): String {
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            return "GRANTED"
        }
        // A busy slot or a prompt that never ran is not a denial: BUSY maps to
        // CONFLICT, never to FORBIDDEN. Waiting is fine here only because the
        // recorder runs on a worker thread.
        return when (
            KeelPlatform.promptPermission(activity, Manifest.permission.RECORD_AUDIO)
        ) {
            true -> "GRANTED"
            false -> "DENIED"
            null -> "BUSY"
        }
    }
}

/**
 * One step of the multi-pick launch chain, kept free of Intent construction so
 * the version-dependent order can be unit-tested on the JVM.
 */
internal data class PickAttempt(val action: String, val allowMultiple: Boolean)

/**
 * API 33+ tries the native photo picker first and falls back to the document
 * pickers when it does not resolve; API 30–32 uses those two directly. Every
 * step must multi-select, so a device where none resolves reports an explicit
 * failure instead of a silent single pick.
 */
internal fun multiPickPlan(sdkInt: Int): List<PickAttempt> {
    val documents = listOf(
        PickAttempt(Intent.ACTION_OPEN_DOCUMENT, allowMultiple = true),
        PickAttempt(Intent.ACTION_GET_CONTENT, allowMultiple = true),
    )
    return if (sdkInt >= Build.VERSION_CODES.TIRAMISU) {
        listOf(PickAttempt(MediaStore.ACTION_PICK_IMAGES, allowMultiple = false)) + documents
    } else {
        documents
    }
}

/**
 * Maps the raw camera permission state to the picker result. Busy, timed out,
 * or unreadable is not a refusal: the shell maps BUSY to CONFLICT instead of
 * FORBIDDEN. Only a granted state runs the capture.
 */
internal fun cameraPickResult(
    state: String,
    capture: () -> String,
): String = when {
    state.startsWith("granted") -> capture()
    state == PERMISSION_PROMPT_TIMED_OUT_RAW || state == PERMISSION_PROMPT_UNKNOWN_RAW -> "BUSY"
    else -> "FORBIDDEN"
}
