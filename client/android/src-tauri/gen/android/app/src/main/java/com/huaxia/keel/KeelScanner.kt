package com.huaxia.keel

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import com.google.zxing.BinaryBitmap
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.multi.qrcode.QRCodeMultiReader
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * A stream is declared dead only for a session that should be producing
 * frames: still running, not halted, and none seen yet. A session that has
 * already produced a frame — or was stopped — never reports `no_frames`.
 */
internal fun shouldReportNoFrames(
    running: Boolean,
    halted: Boolean,
    frameSeen: Boolean,
): Boolean = running && !halted && !frameSeen

/**
 * Settles a bind that finished after the session was halted (a stop or the
 * start timeout landed mid-bind). The camera that just bound must be released
 * through the same teardown before answering failure; nobody else will do it.
 * Returns whether the freshly bound session is still wanted.
 */
internal fun settleLateBind(halted: Boolean, release: () -> Unit): Boolean {
    if (halted) {
        release()
        return false
    }
    return true
}

/** WebView background while the camera preview sits behind it (transparent). */
internal const val SCAN_WEBVIEW_BACKGROUND_ARGB: Int = 0x00000000

/** How teardown must put the WebView background back after a scan session. */
internal sealed interface WebViewBackgroundRestore {
    /** The WebView had no background; clear it so the dark window shows. */
    data object Clear : WebViewBackgroundRestore
    /** The original was a ColorDrawable; paint the same colour back. */
    data class Color(val argb: Int) : WebViewBackgroundRestore
    /** Any other Drawable: restore the captured instance as is. */
    data object OriginalDrawable : WebViewBackgroundRestore
}

/**
 * Picks the teardown restore for the background captured when scanning
 * started. A null original stays null instead of a hard-coded white backdrop;
 * a ColorDrawable gets its original colour back.
 */
internal fun planWebViewBackgroundRestore(
    originalPresent: Boolean,
    originalColorArgb: Int?,
): WebViewBackgroundRestore = when {
    !originalPresent -> WebViewBackgroundRestore.Clear
    originalColorArgb != null -> WebViewBackgroundRestore.Color(originalColorArgb)
    else -> WebViewBackgroundRestore.OriginalDrawable
}

/**
 * Camera preview and QR decoding for the scan overlay.
 *
 * The Rust shell drives this object from a worker thread (`scan_start` /
 * `scan_stop` / `scan_torch`); every CameraX and View call is marshalled to
 * the main thread and the caller waits for it to settle, so a resolved stop
 * really means the camera and the preview are gone.
 *
 * Layering: the PreviewView is inserted directly below the WebView in the
 * Activity's content frame, and the WebView background is made transparent
 * for the session. The page therefore draws over the camera, and the shared
 * UI decides what stays visible while scanning.
 *
 * Only decoded text crosses the bridge ([nativeScanResult]); frames never do
 * and are never buffered.
 */
object KeelScanner {
    private const val TAG = "Keel"
    private const val NO_FRAMES_TIMEOUT_MS = 5_000L
    private const val MIN_DECODE_INTERVAL_MS = 100L
    private const val START_TIMEOUT_S = 5L
    private const val STOP_TIMEOUT_S = 5L
    private const val TORCH_TIMEOUT_S = 3L

    /** Guards only the running flag; the UI-thread work has its own handler. */
    private val lock = Any()
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var running = false

    /**
     * The epoch Rust handed this session at start. Every `nativeScan*` callback
     * echoes it, so Rust can drop a frame from a session that has already
     * stopped even when it reaches JNI after the next start.
     */
    @Volatile
    private var sessionToken = 0L

    /** Clears the token under the same lock `start`/`stop` use for it. */
    private fun clearSessionToken() {
        synchronized(lock) { sessionToken = 0L }
    }

    /** Clears the token only while it still belongs to [expected]. */
    private fun clearSessionTokenIf(expected: Long) {
        synchronized(lock) {
            if (sessionToken == expected) {
                sessionToken = 0L
            }
        }
    }

    /**
     * Set before any teardown begins. An analysis frame that lost the race
     * with a stop drops instead of publishing, so a stop cannot be followed
     * by a result from the same session.
     */
    @Volatile
    private var halted = true

    @Volatile
    private var frameSeen = false
    private var lastDecodeAt = 0L
    private var lastPublished: String? = null

    private var cameraProvider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    /** Main-thread state: whether the torch was switched on for this session. */
    private var torchOn = false
    private var previewView: PreviewView? = null
    private var webView: WebView? = null
    private var webViewBackground: Drawable? = null
    private var analysisExecutor: ExecutorService? = null
    private var lifecycleOwner: LifecycleOwner? = null

    /** One reader for the one analysis thread; it is not thread safe. */
    @Volatile
    private var reader: QRCodeMultiReader? = null

    /**
     * No frame at all within 5 s of a successful bind means the camera or the
     * stream never came up; frames that carry no code are a normal scan and
     * never reach this path. The timeout stops the session and reports through
     * the same error channel as a start failure.
     */
    private val noFramesTimeout = Runnable {
        val token = sessionToken
        if (token != 0L && shouldReportNoFrames(running, halted, frameSeen)) {
            Log.w(TAG, "scanner: no analysis frame within ${NO_FRAMES_TIMEOUT_MS}ms")
            // Report with the session's own token first: the teardown below
            // must not be what decides whether this error is accepted. Clear it
            // only after the error was sent and only if a new session has not
            // replaced it meanwhile; frames racing the failure then fail closed.
            nativeScanError("no_frames", token)
            clearSessionTokenIf(token)
            teardown()
        }
    }

    /** The Activity going away takes the preview surface with it. */
    private val lifecycleObserver = object : DefaultLifecycleObserver {
        override fun onStart(owner: LifecycleOwner) {
            // The camera binds with the Activity again; give the stream a full
            // window instead of counting the time spent stopped.
            if (running && !halted && sessionToken != 0L) {
                frameSeen = false
                mainHandler.removeCallbacks(noFramesTimeout)
                mainHandler.postDelayed(noFramesTimeout, NO_FRAMES_TIMEOUT_MS)
            }
        }

        override fun onStop(owner: LifecycleOwner) {
            // CameraX unbinds while the Activity is stopped, so no frame can
            // arrive. Firing the watchdog behind a backgrounded app would show
            // the failure card on return; onStart re-arms it.
            mainHandler.removeCallbacks(noFramesTimeout)
        }

        override fun onDestroy(owner: LifecycleOwner) {
            halted = true
            synchronized(lock) {
                running = false
                sessionToken = 0L
            }
            // The camera dies with the Activity, so the torch is gone too.
            torchOn = false
            mainHandler.removeCallbacks(noFramesTimeout)
            analysisExecutor?.shutdown()
            analysisExecutor = null
            cameraProvider = null
            camera = null
            previewView = null
            webView = null
            webViewBackground = null
            reader = null
            owner.lifecycle.removeObserver(this)
        }
    }

    @JvmStatic
    fun start(context: Context, token: Long): Boolean {
        val activity = KeelPlatform.activity()
        if (activity == null) {
            Log.w(TAG, "scanner: start without an activity")
            clearSessionToken()
            return false
        }
        // The overlay asks for the camera permission itself; a start that got
        // here without it must fail closed instead of letting CameraX throw.
        if (context.checkSelfPermission(Manifest.permission.CAMERA) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            clearSessionToken()
            return false
        }
        synchronized(lock) {
            // Same critical section as `running`: a stop that lands between
            // this block and the bind sets `halted` again and the bind aborts
            // (checked before binding and again after it returns).
            //
            // The token is refreshed even for a repeat start: Rust treats every
            // start as a new epoch, and the frames of the session that is still
            // running must be stamped with the newest one.
            sessionToken = token
            if (running) {
                return true
            }
            running = true
            halted = false
        }
        frameSeen = false
        torchOn = false
        lastDecodeAt = 0L
        lastPublished = null

        // Provider initialisation only needs a Context and blocks until the
        // camera stack is ready; it must never run on the main thread.
        val provider = try {
            ProcessCameraProvider.getInstance(activity)
                .get(START_TIMEOUT_S, TimeUnit.SECONDS)
        } catch (failure: Throwable) {
            Log.e(TAG, "scanner: camera provider unavailable", failure)
            synchronized(lock) {
                running = false
                sessionToken = 0L
            }
            halted = true
            return false
        }
        cameraProvider = provider

        val cancelled = AtomicBoolean(false)
        val settled = CountDownLatch(1)
        var started = false
        activity.runOnUiThread {
            if (cancelled.get() || halted) {
                settled.countDown()
                return@runOnUiThread
            }
            started = try {
                bind(activity, provider)
            } catch (failure: Throwable) {
                Log.e(TAG, "scanner: camera bind failed", failure)
                teardown()
                false
            }
            settled.countDown()
        }
        if (!settled.await(START_TIMEOUT_S, TimeUnit.SECONDS) || !started || halted) {
            cancelled.set(true)
            synchronized(lock) {
                running = false
                sessionToken = 0L
            }
            halted = true
            return false
        }
        return true
    }

    /**
     * Requests the camera stop. The request is accepted as soon as this
     * returns: the barrier is up and the release has been handed to the main
     * thread. It does **not** mean the camera is released — the wait below is
     * best effort, and a timeout still leaves an accepted, unfinished stop.
     * A caller that must answer only after the release keys on the main-thread
     * completion signal, never on this return value.
     */
    @JvmStatic
    fun stop() {
        // The barrier precedes the teardown: nothing this session publishes can
        // follow a resolved stop. The teardown runs even when `running` already
        // reads false — a start that lost the race with an earlier stop can
        // have bound after it, and no other path would release that camera.
        halted = true
        synchronized(lock) {
            running = false
            // The session is accepted as gone here. Whatever the analysis
            // thread is still holding now carries 0, which Rust drops before
            // it can wait on the gate, queue or halt. Only `start` sets the
            // token again.
            sessionToken = 0L
        }
        // `running` reads false here in that leak case, not only when the
        // session was live — so nothing below may test it.
        mainHandler.removeCallbacks(noFramesTimeout)
        if (Looper.myLooper() == Looper.getMainLooper()) {
            teardown()
        } else {
            // Best effort only: on timeout the stop is still accepted and the
            // posted teardown still runs when the main thread gets there.
            val settled = CountDownLatch(1)
            mainHandler.post {
                teardown()
                settled.countDown()
            }
            settled.await(STOP_TIMEOUT_S, TimeUnit.SECONDS)
        }
    }

    @JvmStatic
    fun setTorch(on: Boolean): Boolean {
        if (halted || sessionToken == 0L) {
            return false
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return applyTorch(on)
        }
        val settled = CountDownLatch(1)
        var applied = false
        mainHandler.post {
            applied = applyTorch(on)
            settled.countDown()
        }
        return settled.await(TORCH_TIMEOUT_S, TimeUnit.SECONDS) && applied
    }

    /** Main thread only. */
    private fun bind(activity: Activity, provider: ProcessCameraProvider): Boolean {
        val owner = activity as? LifecycleOwner ?: return false
        val content = activity.findViewById<View>(android.R.id.content) ?: return false
        val webView = findWebView(content) ?: return false
        val parent = webView.parent as? ViewGroup ?: return false

        val preview = PreviewView(activity).apply {
            scaleType = PreviewView.ScaleType.FILL_CENTER
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        // Behind the WebView, above the Activity's own content background: the
        // preview takes the WebView's z index and pushes it up by one.
        parent.addView(preview, parent.indexOfChild(webView))
        previewView = preview
        webViewBackground = webView.background
        webView.setBackgroundColor(SCAN_WEBVIEW_BACKGROUND_ARGB)
        this.webView = webView

        val executor = Executors.newSingleThreadExecutor()
        analysisExecutor = executor
        reader = QRCodeMultiReader()
        val analysis = ImageAnalysis.Builder()
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
            .build()
        analysis.setAnalyzer(executor) { image -> analyze(image) }
        val previewUseCase = Preview.Builder().build().also {
            it.setSurfaceProvider(preview.surfaceProvider)
        }
        owner.lifecycle.addObserver(lifecycleObserver)
        lifecycleOwner = owner

        return try {
            provider.unbindAll()
            camera = provider.bindToLifecycle(
                owner,
                CameraSelector.DEFAULT_BACK_CAMERA,
                previewUseCase,
                analysis,
            )
            // A stop or the start timeout may have landed while the camera was
            // binding; no other path will release this session, so do it here
            // instead of returning a session nobody owns.
            if (!settleLateBind(halted, ::teardown)) {
                return false
            }
            // Arm the watchdog only while frames can arrive; a start issued
            // while the Activity is stopped waits for onStart to re-arm it.
            if (owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
                mainHandler.removeCallbacks(noFramesTimeout)
                mainHandler.postDelayed(noFramesTimeout, NO_FRAMES_TIMEOUT_MS)
            }
            true
        } catch (failure: Throwable) {
            Log.e(TAG, "scanner: camera bind failed", failure)
            teardown()
            false
        }
    }

    /**
     * Routes the release to the main thread: a caller already there runs it
     * inline, any other thread only posts it. Touching the preview views or
     * CameraX off the main thread damages silently instead of failing where
     * it can be found, so that is never allowed to happen here.
     */
    private fun teardown() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            teardownOnMain()
        } else {
            mainHandler.post { teardownOnMain() }
        }
    }

    /** Main thread only; the whole release lives here. */
    private fun teardownOnMain() {
        // A misrouted call fails loudly in debug builds; a release build is
        // kept alive rather than crashing the whole wallet. Calls arrive here
        // only through [teardown], which routes them to this thread.
        if (BuildConfig.DEBUG) {
            check(Looper.myLooper() == Looper.getMainLooper()) {
                "scanner teardown must run on the main thread"
            }
        }
        halted = true
        synchronized(lock) { running = false }
        mainHandler.removeCallbacks(noFramesTimeout)
        lifecycleOwner?.lifecycle?.removeObserver(lifecycleObserver)
        lifecycleOwner = null
        reader = null
        // The lock path shares this teardown, and the torch must be off behind
        // a lock screen; unbinding happens to release it today, but that is not
        // part of the contract. Off is a no-op when the torch never lit.
        if (torchOn) {
            try {
                camera?.cameraControl?.enableTorch(false)
            } catch (failure: Throwable) {
                Log.w(TAG, "scanner: torch release failed", failure)
            }
            torchOn = false
        }
        try {
            cameraProvider?.unbindAll()
        } catch (failure: Throwable) {
            Log.w(TAG, "scanner: unbind failed", failure)
        }
        cameraProvider = null
        camera = null
        analysisExecutor?.shutdown()
        analysisExecutor = null
        previewView?.let { view ->
            (view.parent as? ViewGroup)?.removeView(view)
        }
        previewView = null
        webView?.let { view ->
            val original = webViewBackground
            when (
                val restore = planWebViewBackgroundRestore(
                    originalPresent = original != null,
                    originalColorArgb = (original as? ColorDrawable)?.color,
                )
            ) {
                WebViewBackgroundRestore.Clear -> view.background = null
                is WebViewBackgroundRestore.Color -> view.setBackgroundColor(restore.argb)
                WebViewBackgroundRestore.OriginalDrawable -> view.background = original
            }
        }
        webView = null
        webViewBackground = null
    }

    /** Analysis thread. */
    private fun analyze(image: ImageProxy) {
        try {
            if (halted) {
                return
            }
            // Capture the session token once at entry and carry it through
            // decoding: a stop clears it and a new start replaces it, so a
            // frame can never borrow the next session's token.
            val token = sessionToken
            if (token == 0L) {
                return
            }
            if (!frameSeen) {
                frameSeen = true
                mainHandler.removeCallbacks(noFramesTimeout)
            }
            val now = SystemClock.elapsedRealtime()
            if (now - lastDecodeAt < MIN_DECODE_INTERVAL_MS) {
                return
            }
            lastDecodeAt = now
            publish(decode(image), token)
        } catch (failure: Throwable) {
            Log.w(TAG, "scanner: frame decode failed", failure)
        } finally {
            image.close()
        }
    }

    private fun decode(image: ImageProxy): List<String> {
        val plane = image.planes[0]
        val buffer = plane.buffer
        val stride = plane.rowStride
        val size = stride * image.height
        // The Y plane is padded to the row stride. The source keeps that stride
        // as its width and crops to the visible width, so rows stay aligned;
        // the padding bytes stay zero and are never decoded as pixels.
        val data = ByteArray(if (size > buffer.remaining()) size else buffer.remaining())
        buffer.get(data, 0, buffer.remaining())
        val source = PlanarYUVLuminanceSource(
            data,
            stride,
            image.height,
            0,
            0,
            image.width,
            image.height,
            false,
        )
        val bitmap = BinaryBitmap(HybridBinarizer(source))
        return try {
            reader?.decodeMultiple(bitmap)?.map { it.text } ?: emptyList()
        } catch (_: NotFoundException) {
            emptyList()
        }
    }

    /**
     * Publishes one frame's texts. Repeats are dropped: the UI tracks which
     * codes are in view and only needs a new frame when the set changes.
     */
    private fun publish(texts: List<String>, token: Long) {
        if (halted || token == 0L || token != sessionToken) {
            return
        }
        val key = texts.joinToString("\u0000")
        if (key == lastPublished) {
            return
        }
        lastPublished = key
        nativeScanResult(texts.toTypedArray(), token)
    }

    /** Main thread only. */
    private fun applyTorch(on: Boolean): Boolean {
        val camera = camera ?: return false
        if (!camera.cameraInfo.hasFlashUnit()) {
            return false
        }
        return try {
            camera.cameraControl.enableTorch(on)
            torchOn = on
            true
        } catch (failure: Throwable) {
            Log.w(TAG, "scanner: torch switch failed", failure)
            false
        }
    }

    private fun findWebView(view: View): WebView? {
        if (view is WebView) {
            return view
        }
        if (view is ViewGroup) {
            for (index in 0 until view.childCount) {
                findWebView(view.getChildAt(index))?.let { return it }
            }
        }
        return null
    }

    external fun nativeScanResult(texts: Array<String>, token: Long)

    external fun nativeScanError(kind: String, token: Long)
}
