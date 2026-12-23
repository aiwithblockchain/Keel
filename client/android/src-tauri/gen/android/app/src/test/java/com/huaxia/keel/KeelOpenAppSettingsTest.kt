package com.huaxia.keel

import android.content.ActivityNotFoundException
import android.content.Intent
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelOpenAppSettingsTest {
    @Test
    fun notificationsTriesNotificationSettingsThenAppDetails() {
        val specs = appSettingsIntentSpecs(notifications = true, packageName = "com.example.keel")
        assertEquals(2, specs.size)
        assertEquals(
            AppSettingsIntentSpec(
                action = "android.settings.APP_NOTIFICATION_SETTINGS",
                dataUri = null,
                packageExtra = "android.provider.extra.APP_PACKAGE" to "com.example.keel",
                flags = Intent.FLAG_ACTIVITY_NEW_TASK,
            ),
            specs[0],
        )
        assertEquals(
            AppSettingsIntentSpec(
                action = "android.settings.APPLICATION_DETAILS_SETTINGS",
                dataUri = "package:com.example.keel",
                packageExtra = null,
                flags = Intent.FLAG_ACTIVITY_NEW_TASK,
            ),
            specs[1],
        )
    }

    @Test
    fun nonNotificationTargetsUseAppDetailsOnly() {
        val specs = appSettingsIntentSpecs(notifications = false, packageName = "com.example.keel")
        assertEquals(
            listOf(
                AppSettingsIntentSpec(
                    action = "android.settings.APPLICATION_DETAILS_SETTINGS",
                    dataUri = "package:com.example.keel",
                    packageExtra = null,
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK,
                ),
            ),
            specs,
        )
    }

    @Test
    fun notificationSettingsSuccessStopsBeforeAppDetails() {
        val specs = appSettingsIntentSpecs(notifications = true, packageName = "com.example.keel")
        val attempts = mutableListOf<AppSettingsIntentSpec>()
        val reported = mutableListOf<Pair<AppSettingsIntentSpec, Throwable>>()
        val result =
            tryAppSettingsSpecs(
                specs,
                start = { spec -> attempts += spec },
                onFailure = { spec, error -> reported += spec to error },
            )
        assertTrue(result)
        assertEquals(listOf(specs[0]), attempts)
        assertEquals("android.settings.APP_NOTIFICATION_SETTINGS", attempts.single().action)
        assertFalse(attempts.any { it.action == specs[1].action })
        assertTrue(reported.isEmpty())
    }

    @Test
    fun notificationSettingsStartFailureFallsBackToAppDetails() {
        val failures =
            listOf(
                ActivityNotFoundException("no notification settings activity"),
                SecurityException("notification settings denied"),
            )
        for (failure in failures) {
            val specs = appSettingsIntentSpecs(notifications = true, packageName = "com.example.keel")
            val attempts = mutableListOf<AppSettingsIntentSpec>()
            val reported = mutableListOf<Pair<AppSettingsIntentSpec, Throwable>>()
            val result =
                tryAppSettingsSpecs(
                    specs,
                    start = { spec ->
                        attempts += spec
                        if (spec.action == specs[0].action) {
                            throw failure
                        }
                    },
                    onFailure = { spec, error -> reported += spec to error },
                )
            assertTrue("expected fallback success for ${failure.javaClass.simpleName}", result)
            assertEquals(specs, attempts)
            assertEquals(listOf(specs[0]), reported.map { it.first })
            assertEquals(failure, reported.single().second)
        }
    }

    @Test
    fun bothSettingsPagesFailingReturnsFalse() {
        val specs = appSettingsIntentSpecs(notifications = true, packageName = "com.example.keel")
        val attempts = mutableListOf<String>()
        val result =
            tryAppSettingsSpecs(
                specs,
                start = { spec ->
                    attempts += spec.action
                    throw SecurityException("blocked")
                },
            )
        assertFalse(result)
        assertEquals(specs.map { it.action }, attempts)
    }

    @Test
    fun appDetailsFailureReturnsFalse() {
        val specs = appSettingsIntentSpecs(notifications = false, packageName = "com.example.keel")
        val result =
            tryAppSettingsSpecs(
                specs,
                start = { throw ActivityNotFoundException("no app details activity") },
            )
        assertFalse(result)
    }

    @Test
    fun androidAdapterMapsSpecsAndLogsOnlyStageAndExceptionClass() {
        val source = keelPlatformSource()
        val open =
            keelFunctionBody(
                source,
                "fun openAppSettings(context: Context, notifications: Boolean): Boolean",
            )
        val specs = keelFunctionBody(source, "internal fun appSettingsIntentSpecs(")
        val tryStart = keelFunctionBody(source, "internal fun tryAppSettingsSpecs(")
        val build =
            keelFunctionBody(
                source,
                "private fun buildAppSettingsIntent(spec: AppSettingsIntentSpec): Intent",
            )
        val relevant = listOf(open, specs, tryStart, build).joinToString("\n")

        assertTrue(open.contains("tryAppSettingsSpecs("))
        assertTrue(open.contains("appSettingsIntentSpecs(notifications, packageName)"))
        assertTrue(open.contains("context.startActivity(buildAppSettingsIntent(spec))"))
        assertTrue(build.contains("Intent(spec.action, Uri.parse(spec.dataUri))"))
        assertTrue(build.contains("intent.putExtra(key, value)"))
        assertTrue(build.contains("intent.addFlags(spec.flags)"))

        val logCalls = Regex("Log\\.w\\([\\s\\S]*?\\)").findAll(open).map { it.value }.toList()
        assertEquals(2, logCalls.size)
        for (call in logCalls) {
            assertTrue(call.contains("error.javaClass.simpleName"))
            assertFalse("failure log must not include packageName: $call", call.contains("packageName"))
            assertFalse("failure log must not include context: $call", call.contains("context"))
        }
        assertTrue(
            open.contains(
                "\"openAppSettings failed at \${spec.action}: \${error.javaClass.simpleName}\"",
            ),
        )
        assertTrue(
            open.contains(
                "\"openAppSettings failed before start: \${error.javaClass.simpleName}\"",
            ),
        )

        assertFalse(relevant.contains("resolveActivity"))
        assertFalse(relevant.contains("NotificationChannel"))
    }
}

private fun keelFunctionBody(source: String, signature: String): String {
    val start = source.indexOf(signature)
    require(start >= 0) { "missing $signature" }
    var open = -1
    var lineStart = start
    while (lineStart < source.length) {
        val nextBreak = source.indexOf('\n', lineStart)
        val lineEnd = if (nextBreak < 0) source.length else nextBreak
        val line = source.substring(lineStart, lineEnd).trimEnd()
        if (line.endsWith("{")) {
            open = lineStart + line.lastIndexOf('{')
            break
        }
        lineStart = lineEnd + 1
    }
    require(open >= 0) { "missing body for $signature" }
    var depth = 0
    for (index in open until source.length) {
        when (source[index]) {
            '{' -> depth += 1
            '}' -> {
                depth -= 1
                if (depth == 0) {
                    return source.substring(start, index + 1)
                }
            }
        }
    }
    error("unterminated body for $signature")
}

private fun keelPlatformSource(): String {
    val relative = "src/main/java/com/huaxia/keel/KeelPlatform.kt"
    var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
    while (dir != null) {
        for (
            candidate in
                listOf(
                    File(dir, relative),
                    File(dir, "client/android/src-tauri/gen/android/app/$relative"),
                )
        ) {
            if (candidate.isFile) {
                return candidate.readText()
            }
        }
        dir = dir.parentFile
    }
    error("KeelPlatform.kt not found from ${System.getProperty("user.dir")}")
}
