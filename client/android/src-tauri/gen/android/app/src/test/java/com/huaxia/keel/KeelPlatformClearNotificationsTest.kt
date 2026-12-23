package com.huaxia.keel

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelPlatformClearNotificationsTest {
    @Test
    fun foregroundGuardBlocksClearWhenNotForeground() {
        var calls = 0
        val cleared =
            clearDeliveredNotificationsIfCurrent(false, 2L, 2L) {
                calls += 1
            }
        assertFalse(cleared)
        assertEquals(0, calls)
    }

    @Test
    fun foregroundGuardClearsOnceWhenForeground() {
        var calls = 0
        val cleared =
            clearDeliveredNotificationsIfCurrent(true, 2L, 2L) {
                calls += 1
            }
        assertTrue(cleared)
        assertEquals(1, calls)
    }

    @Test
    fun generationMismatchBlocksClear() {
        var calls = 0
        val cleared =
            clearDeliveredNotificationsIfCurrent(true, 3L, 2L) {
                calls += 1
            }
        assertFalse(cleared)
        assertEquals(0, calls)
    }

    @Test
    fun foregroundGuardFailsClosedWhenCancelThrows() {
        val cleared =
            clearDeliveredNotificationsIfCurrent(true, 2L, 2L) {
                throw IllegalStateException("synthetic")
            }
        assertFalse(cleared)
    }

    @Test
    fun keelPlatformHelperUsesOnlyGuardedCancelAll() {
        val source = appSource("KeelPlatform.kt")
        val signature =
            Regex(
                """@JvmStatic\s+fun\s+clearDeliveredNotifications\s*\(\s*context\s*:\s*Context\s*,\s*expectedGeneration\s*:\s*Long\s*\)\s*:\s*Boolean""",
            )
        assertTrue("helper signature missing", signature.containsMatchIn(source))
        val body = functionBody(source, "clearDeliveredNotifications")
        assertTrue("serial gate missing", body.contains("synchronized(notificationClearGate)"))
        assertTrue("foreground guard missing", body.contains("activityForeground"))
        assertTrue("generation check missing", body.contains("notificationClearGeneration"))
        assertTrue("expected generation missing", body.contains("expectedGeneration"))
        assertTrue("NotificationManager lookup missing", body.contains("NotificationManager"))
        assertTrue("cancelAll missing", body.contains("cancelAll()"))
        assertTrue(
            "shell reset helper missing",
            Regex("""@JvmStatic\s+fun\s+resetNotificationClearGeneration\s*\(\s*\)""")
                .containsMatchIn(source),
        )
        assertTrue(
            "shell generation getter missing",
            Regex("""@JvmStatic\s+fun\s+notificationClearGeneration\s*\(\s*\)\s*:\s*Long""")
                .containsMatchIn(source),
        )
        assertTrue(
            "foreground transition helper missing",
            Regex("""private\s+fun\s+updateActivityForeground\s*\(\s*foreground\s*:\s*Boolean\s*\)""")
                .containsMatchIn(source),
        )
        val foregroundBody = functionBody(source, "updateActivityForeground")
        assertTrue(
            "updateActivityForeground must use serial gate",
            foregroundBody.contains("synchronized(notificationClearGate)"),
        )
        assertTrue(
            "updateActivityForeground must publish foreground",
            foregroundBody.contains("activityForeground = foreground"),
        )
        assertTrue(
            "updateActivityForeground must advance generation",
            foregroundBody.contains("notificationClearGeneration += 1"),
        )
        val getterBody = functionBody(source, "notificationClearGeneration")
        assertTrue(
            "notificationClearGeneration must use serial gate",
            getterBody.contains("synchronized(notificationClearGate)"),
        )
        assertTrue(
            "notificationClearGeneration must return generation",
            getterBody.contains("return notificationClearGeneration"),
        )
        val resetBody = functionBody(source, "resetNotificationClearGeneration")
        assertTrue(
            "resetNotificationClearGeneration must use serial gate",
            resetBody.contains("synchronized(notificationClearGate)"),
        )
        assertTrue(
            "resetNotificationClearGeneration must advance generation",
            resetBody.contains("notificationClearGeneration += 1"),
        )
        assertTrue(
            "resume must advance shell generation",
            source.contains("updateActivityForeground(true)"),
        )
        assertTrue(
            "pause/stop/detach must advance shell generation",
            Regex("""updateActivityForeground\s*\(\s*false\s*\)""").findAll(source).count() >= 3,
        )
        val helper = functionBody(source, "clearDeliveredNotificationsIfCurrent")
        assertTrue("helper foreground check missing", helper.contains("foreground"))
        assertTrue(
            "helper generation execute-check missing",
            helper.contains("currentGeneration != expectedGeneration"),
        )
        assertFalse(
            "helper must not log",
            Regex("""\bLog\s*\.|\bprintln\s*\(|\bSystem\s*\.\s*(?:out|err)\b""")
                .containsMatchIn(body),
        )
        assertFalse(
            "helper must not handle content/mid/token/address/peer",
            Regex("""(?i)\b(?:token|content|address|peer|mid)\b""").containsMatchIn(body),
        )
        assertFalse(
            "KeelPlatform must not build local notifications",
            Regex(
                """NotificationCompat|NotificationChannel|Notification\s*\.\s*Builder|\.notify\s*\(""",
            ).containsMatchIn(source),
        )
        assertEquals(
            "cancelAll must appear only in the notification clear helper",
            2,
            Regex("""\bcancelAll\s*\(""").findAll(source).count(),
        )
    }

    @Test
    fun keelPushStillHasNoNotificationClearOrLocalBuilder() {
        val source = appSource("KeelPush.kt")
        assertFalse(source.contains("NotificationManager"))
        assertFalse(source.contains("cancelAll"))
        assertFalse(source.contains("NotificationCompat"))
    }

    private fun functionBody(source: String, name: String): String {
        val match = Regex("""\bfun\s+""" + Regex.escape(name) + """\s*\(""").find(source)
            ?: error("function $name not found")
        val open = source.indexOf('{', match.range.last + 1)
        if (open < 0) error("function $name has no body")
        var depth = 0
        for (index in open until source.length) {
            when (source[index]) {
                '{' -> depth += 1
                '}' -> {
                    depth -= 1
                    if (depth == 0) return source.substring(open, index + 1)
                }
            }
        }
        error("unterminated function $name")
    }

    private fun appSource(name: String): String {
        val relative = "src/main/java/com/huaxia/keel/$name"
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
        error("$name not found from ${System.getProperty("user.dir")}")
    }
}
