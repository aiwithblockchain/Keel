package com.huaxia.keel

import android.content.Intent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelPushTest {
    private val validMid = "QkJCQkJCQkJCQkJCQkJCQg"

    @Test
    fun canonicalMidIsExtractedAndClearedWithMarkers() {
        val extras =
            hashMapOf<String, Any?>(
                "google.message_id" to "0:1%abc",
                "mid" to validMid,
                "v" to "1",
            )
        val decision = KeelPushDecision.consumeClick(extras)
        assertTrue(decision.wake)
        assertEquals("0:1%abc", decision.marker)
        assertEquals(validMid, decision.mid)
        assertEquals(mapOf("v" to "1"), extras)
    }

    @Test
    fun invalidMidStillWakesWithoutHintAndIsAlwaysCleared() {
        val invalidMids =
            listOf<Any?>(
                null,
                "",
                "short",
                validMid.dropLast(1),
                validMid + "A",
                "!".repeat(22),
                123,
            )
        for (invalid in invalidMids) {
            val extras = hashMapOf<String, Any?>("gcm.message_id" to "1:2", "mid" to invalid)
            val decision = KeelPushDecision.consumeClick(extras)
            assertTrue(decision.wake)
            assertEquals("1:2", decision.marker)
            assertNull(decision.mid)
            assertFalse(extras.containsKey("mid"))
            assertTrue(extras.isEmpty())
        }
        assertEquals(validMid, KeelPushDecision.isCanonicalMid(validMid))
        assertNull(KeelPushDecision.isCanonicalMid("bad"))
    }

    @Test
    fun historyReplayIsRecognizedByIntentFlag() {
        assertTrue(KeelPushDecision.isHistoryReplay(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))
        assertFalse(KeelPushDecision.isHistoryReplay(0))
        assertFalse(KeelPushDecision.isHistoryReplay(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    @Test
    fun pendingWakeResolvesTtlEmptyAndClearsOnce() {
        val now = 1_000_000L
        assertNull(
            consumePendingWakeRecord(
                PendingWakeRecord(pending = false, mid = validMid, queuedAt = now),
                now,
            ),
        )
        assertEquals(
            validMid,
            consumePendingWakeRecord(
                PendingWakeRecord(pending = true, mid = validMid, queuedAt = now),
                now + PENDING_WAKE_TTL_MS,
            ),
        )
        assertEquals(
            "",
            consumePendingWakeRecord(
                PendingWakeRecord(pending = true, mid = validMid, queuedAt = now),
                now + PENDING_WAKE_TTL_MS + 1,
            ),
        )
        assertEquals(
            "",
            consumePendingWakeRecord(
                PendingWakeRecord(pending = true, mid = validMid, queuedAt = now),
                now - 1,
            ),
        )
        assertEquals(
            "",
            consumePendingWakeRecord(
                PendingWakeRecord(pending = true, mid = validMid, queuedAt = 0L),
                now,
            ),
        )
        for (badMid in listOf(null, "", "bad", "!".repeat(22))) {
            assertEquals(
                "",
                consumePendingWakeRecord(
                    PendingWakeRecord(pending = true, mid = badMid, queuedAt = now),
                    now + 1,
                ),
            )
        }

        var stored: PendingWakeRecord? = PendingWakeRecord(true, validMid, now)
        var clears = 0
        val first =
            consumePendingWakeOnce(
                read = { stored ?: PendingWakeRecord(false, null, 0L) },
                clear = {
                    clears += 1
                    stored = null
                },
                now = now + 1000L,
            )
        assertEquals(validMid, first)
        assertEquals(1, clears)

        val second =
            consumePendingWakeOnce(
                read = { stored ?: PendingWakeRecord(false, null, 0L) },
                clear = { clears += 1 },
                now = now + 2000L,
            )
        assertNull(second)
        assertEquals(2, clears)
    }
    @Test
    fun fcmClickMarkerConsumesOnceAndClearsAllMarkers() {
        val extras = HashMap<String, Any?>(
            mapOf(
                "google.message_id" to "0:1%abc",
                "google.sent_time" to 123456789L,
                "gcm.notification.title_loc_key" to "KEEL_GENERIC_MSG_TITLE",
                "v" to "1",
            ),
        )
        assertTrue(KeelPushDecision.isWakeClick(extras))
        assertTrue(KeelPushDecision.consumeWakeClick(extras))
        assertFalse(KeelPushDecision.isWakeClick(extras))
        assertFalse(KeelPushDecision.consumeWakeClick(extras))
        assertEquals(mapOf("gcm.notification.title_loc_key" to "KEEL_GENERIC_MSG_TITLE", "v" to "1"), extras)
    }

    @Test
    fun gcmMessageIdFallbackAlsoWakesAndClears() {
        val extras = HashMap<String, Any?>(mapOf("gcm.message_id" to "1:2"))
        assertTrue(KeelPushDecision.consumeWakeClick(extras))
        assertTrue(extras.isEmpty())
    }

    @Test
    fun launcherIntentWithNoMarkersDoesNotWake() {
        val extras = HashMap<String, Any?>(mapOf("from" to "launcher"))
        assertFalse(KeelPushDecision.consumeWakeClick(extras))
        assertEquals(mapOf("from" to "launcher"), extras)
    }

    @Test
    fun emptyMarkerValuesDoNotWake() {
        val extras = HashMap<String, Any?>(
            mapOf("google.message_id" to "", "gcm.message_id" to null),
        )
        assertFalse(KeelPushDecision.consumeWakeClick(extras))
        assertTrue(extras.isEmpty())
    }

    @Test
    fun foregroundSuppressesBannerAndBackgroundUsesSystemNotification() {
        assertTrue(KeelPushDecision.shouldSuppressBanner(isForeground = true))
        assertFalse(KeelPushDecision.shouldSuppressBanner(isForeground = false))
        assertFalse(
            KeelPushDecision.backgroundSystemNotificationExpected(
                isForeground = true,
                hasNotificationPayload = true,
            ),
        )
        assertTrue(
            KeelPushDecision.backgroundSystemNotificationExpected(
                isForeground = false,
                hasNotificationPayload = true,
            ),
        )
        assertFalse(
            KeelPushDecision.backgroundSystemNotificationExpected(
                isForeground = false,
                hasNotificationPayload = false,
            ),
        )
    }

    @Test
    fun foregroundMessageWakesWithoutMidAndBackgroundDoesNotWake() {
        var wakes = 0
        handleMessageReceivedWith(
            isForeground = true,
            hasNotificationPayload = true,
            wake = { wakes += 1 },
        )
        assertEquals(1, wakes)

        handleMessageReceivedWith(
            isForeground = false,
            hasNotificationPayload = true,
            wake = { wakes += 1 },
        )
        assertEquals(1, wakes)

        handleMessageReceivedWith(
            isForeground = true,
            hasNotificationPayload = false,
            wake = { wakes += 1 },
        )
        assertEquals(2, wakes)

        // JNI unavailability must not escape the FCM callback.
        handleMessageReceivedWith(
            isForeground = true,
            hasNotificationPayload = true,
            wake = { throw RuntimeException("native unavailable") },
        )
    }

    @Test
    fun noGmsOrUnreadyFirebaseMapsToUnavailable() {
        assertFalse(KeelPushDecision.pushAvailable(isGmsAvailable = false, firebaseReady = true))
        assertFalse(KeelPushDecision.pushAvailable(isGmsAvailable = true, firebaseReady = false))
        assertFalse(KeelPushDecision.pushAvailable(isGmsAvailable = false, firebaseReady = false))
        assertTrue(KeelPushDecision.pushAvailable(isGmsAvailable = true, firebaseReady = true))
    }

    @Test
    fun currentTokenRequiresGmsAndFirebaseWithCachedToken() {
        // GMS present but Firebase unready (e.g. no google-services.json)
        // must fail closed even when a cached token exists.
        val unready = KeelPushDecision.pushAvailable(isGmsAvailable = true, firebaseReady = false)
        assertFalse(unready)
        assertNull(KeelPushDecision.usableToken(unready, "cached-fcm-token"))
        val noGms = KeelPushDecision.pushAvailable(isGmsAvailable = false, firebaseReady = true)
        assertFalse(noGms)
        assertNull(KeelPushDecision.usableToken(noGms, "cached-fcm-token"))
        val ready = KeelPushDecision.pushAvailable(isGmsAvailable = true, firebaseReady = true)
        assertTrue(ready)
        assertEquals("cached-fcm-token", KeelPushDecision.usableToken(ready, "cached-fcm-token"))
        assertNull(KeelPushDecision.usableToken(ready, null))
        assertNull(KeelPushDecision.usableToken(ready, ""))
    }

    @Test
    fun coldStartUnconsumedMarkerWakesWhileConsumedMarkerReplayDoesNot() {
        // With or without a saved state, MainActivity passes the intent here;
        // the marker/id comparison decides: a fresh click wakes once, while a
        // replayed consumed intent (including Activity recreation) is ignored.
        val extras = mapOf(
            "google.message_id" to "0:1%abc",
            "google.sent_time" to 123456789L,
        )
        val marker = KeelPushDecision.wakeMarker(extras)
        assertEquals("0:1%abc", marker)
        assertTrue(KeelPushDecision.shouldWakeForMarker(marker, consumedMarker = null))
        assertFalse(KeelPushDecision.shouldWakeForMarker(marker, consumedMarker = "0:1%abc"))
        assertTrue(KeelPushDecision.shouldWakeForMarker("0:2%def", consumedMarker = "0:1%abc"))
        assertFalse(KeelPushDecision.shouldWakeForMarker(null, consumedMarker = null))
        assertEquals(
            "123456789",
            KeelPushDecision.wakeMarker(mapOf("google.sent_time" to 123456789L)),
        )
    }

    @Test
    fun tokenFetchRequiresAvailableAndGrantedWithoutPrompting() {
        assertFalse(KeelPushDecision.canRequestToken(isAvailable = false, permissionGranted = true))
        assertFalse(KeelPushDecision.canRequestToken(isAvailable = true, permissionGranted = false))
        assertFalse(KeelPushDecision.canRequestToken(isAvailable = false, permissionGranted = false))
        assertTrue(KeelPushDecision.canRequestToken(isAvailable = true, permissionGranted = true))
    }

    @Test
    fun clearClickExtrasRemovesMarkersAndMidFromMap() {
        val extras =
            mutableMapOf<String, Any?>(
                "google.message_id" to "0:1",
                "gcm.message_id" to "1:2",
                "google.sent_time" to 3L,
                "mid" to validMid,
                "keep" to "v",
            )
        clearClickExtras { key -> extras.remove(key) }
        assertEquals(mapOf("keep" to "v"), extras)
    }

    @Test
    fun clearClickExtrasContinuesWhenOneRemovalThrows() {
        val extras =
            mutableMapOf<String, Any?>(
                "google.message_id" to "0:1",
                "gcm.message_id" to "1:2",
                "google.sent_time" to 3L,
                "mid" to validMid,
                "keep" to "v",
            )
        var attempts = 0
        clearClickExtras { key ->
            attempts += 1
            if (key == "google.message_id") throw RuntimeException("remove failed")
            extras.remove(key)
        }
        assertEquals(4, attempts)
        assertTrue(extras.containsKey("google.message_id"))
        assertFalse(extras.containsKey("gcm.message_id"))
        assertFalse(extras.containsKey("google.sent_time"))
        assertFalse(extras.containsKey("mid"))
        assertEquals("v", extras["keep"])
    }

    @Test
    fun historyReplayClearsMidAndWritesNoPending() {
        val extras =
            mutableMapOf<String, Any?>(
                "google.message_id" to "0:1",
                "mid" to validMid,
                "keep" to "v",
            )
        val prefs = FakePrefs()
        val wakes = mutableListOf<String>()
        handleClickIntentWith(
            flags = Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            extras = extras,
            clearExtras = { clearClickExtras { key -> extras.remove(key) } },
            prefs = prefs,
            wake = { wakes.add(it) },
            now = 1_000L,
        )
        assertTrue(wakes.isEmpty())
        assertFalse(extras.containsKey("mid"))
        assertFalse(extras.containsKey("google.message_id"))
        assertEquals("v", extras["keep"])
        assertFalse(prefs.values.containsKey(KEY_WAKE_PENDING))
        assertFalse(prefs.values.containsKey(KEY_WAKE_PENDING_MID))
        assertFalse(prefs.values.containsKey(KEY_WAKE_PENDING_AT))
        assertEquals("0:1", prefs.getString(KEY_LAST_WAKE_MARKER, null))
    }

    @Test
    fun clickIntentSuccessClearsExtrasWakesWithMidAndWritesNoPending() {
        val extras =
            mutableMapOf<String, Any?>(
                "google.message_id" to "0:1",
                "mid" to validMid,
                "keep" to "v",
            )
        val prefs = FakePrefs()
        val wakes = mutableListOf<String>()
        handleClickIntentWith(
            flags = 0,
            extras = extras,
            clearExtras = { clearClickExtras { key -> extras.remove(key) } },
            prefs = prefs,
            wake = { wakes.add(it) },
            now = 2_000L,
        )
        assertEquals(listOf(validMid), wakes)
        assertEquals(mapOf("keep" to "v"), extras)
        assertEquals("0:1", prefs.getString(KEY_LAST_WAKE_MARKER, null))
        assertFalse(prefs.values.containsKey(KEY_WAKE_PENDING))
        assertFalse(prefs.values.containsKey(KEY_WAKE_PENDING_MID))
        assertFalse(prefs.values.containsKey(KEY_WAKE_PENDING_AT))
    }

    @Test
    fun clickIntentInvalidMidStillWakesWithoutHint() {
        val extras =
            mutableMapOf<String, Any?>(
                "google.message_id" to "0:1",
                "mid" to "bad",
            )
        val prefs = FakePrefs()
        val wakes = mutableListOf<String>()
        handleClickIntentWith(
            flags = 0,
            extras = extras,
            clearExtras = { clearClickExtras { key -> extras.remove(key) } },
            prefs = prefs,
            wake = { wakes.add(it) },
            now = 2_100L,
        )
        assertEquals(listOf(""), wakes)
        assertTrue(extras.isEmpty())
        assertFalse(prefs.values.containsKey(KEY_WAKE_PENDING))
    }

    @Test
    fun clickIntentWakeFailureWritesPendingAfterClearingAndMarker() {
        val extras =
            mutableMapOf<String, Any?>(
                "google.message_id" to "0:1",
                "mid" to validMid,
                "keep" to "v",
            )
        val order = mutableListOf<String>()
        val prefs =
            FakePrefs { keys ->
                when {
                    keys.contains(KEY_WAKE_PENDING) -> order.add("pending")
                    keys.contains(KEY_LAST_WAKE_MARKER) -> order.add("marker")
                    else -> order.add("edit")
                }
            }
        val now = 1_234_567L
        handleClickIntentWith(
            flags = 0,
            extras = extras,
            clearExtras = {
                order.add("clear")
                clearClickExtras { key -> extras.remove(key) }
            },
            prefs = prefs,
            wake = {
                order.add("wake")
                throw RuntimeException("native unavailable")
            },
            now = now,
        )
        assertEquals(listOf("clear", "marker", "wake", "pending"), order)
        assertFalse(extras.containsKey("mid"))
        assertFalse(extras.containsKey("google.message_id"))
        assertEquals("v", extras["keep"])
        assertTrue(prefs.getBoolean(KEY_WAKE_PENDING, false))
        assertEquals(validMid, prefs.getString(KEY_WAKE_PENDING_MID, null))
        assertEquals(now, prefs.getLong(KEY_WAKE_PENDING_AT, 0L))
        assertEquals("0:1", prefs.getString(KEY_LAST_WAKE_MARKER, null))
    }

    @Test
    fun pendingWakePrefsReadClearTtlAndInvalidMid() {
        val now = 2_000_000L
        fun seeded(mid: String?, queuedAt: Long): FakePrefs {
            val prefs = FakePrefs()
            prefs.edit { editor ->
                editor.putBoolean(KEY_WAKE_PENDING, true)
                if (mid != null) editor.putString(KEY_WAKE_PENDING_MID, mid)
                editor.putLong(KEY_WAKE_PENDING_AT, queuedAt)
            }
            return prefs
        }

        val fresh = seeded(validMid, now)
        assertEquals(validMid, consumePendingWakeFrom(fresh, now + PENDING_WAKE_TTL_MS))
        assertTrue(fresh.values.isEmpty())
        assertNull(consumePendingWakeFrom(fresh, now + PENDING_WAKE_TTL_MS + 1))

        val expired = seeded(validMid, now)
        assertEquals("", consumePendingWakeFrom(expired, now + PENDING_WAKE_TTL_MS + 1))
        assertTrue(expired.values.isEmpty())

        val future = seeded(validMid, now)
        assertEquals("", consumePendingWakeFrom(future, now - 1))
        assertTrue(future.values.isEmpty())

        val invalid = seeded("bad", now)
        assertEquals("", consumePendingWakeFrom(invalid, now + 1))
        assertTrue(invalid.values.isEmpty())

        val empty = FakePrefs()
        assertNull(consumePendingWakeFrom(empty, now))
        assertTrue(empty.values.isEmpty())
    }

    @Test
    fun writePendingWakeStoresCanonicalMidAndDropsInvalidHint() {
        val prefs = FakePrefs()
        writePendingWake(prefs, validMid, 42L)
        assertTrue(prefs.getBoolean(KEY_WAKE_PENDING, false))
        assertEquals(validMid, prefs.getString(KEY_WAKE_PENDING_MID, null))
        assertEquals(42L, prefs.getLong(KEY_WAKE_PENDING_AT, 0L))

        writePendingWake(prefs, null, 43L)
        assertTrue(prefs.getBoolean(KEY_WAKE_PENDING, false))
        assertNull(prefs.getString(KEY_WAKE_PENDING_MID, null))
        assertEquals(43L, prefs.getLong(KEY_WAKE_PENDING_AT, 0L))

        writePendingWake(prefs, "bad", 44L)
        assertNull(prefs.getString(KEY_WAKE_PENDING_MID, null))
        assertEquals(44L, prefs.getLong(KEY_WAKE_PENDING_AT, 0L))
    }
}

private class FakePrefs(
    private val onEdit: (List<String>) -> Unit = {},
) : PushPrefs {
    val values = mutableMapOf<String, Any>()

    override fun getBoolean(key: String, defaultValue: Boolean): Boolean =
        values[key] as? Boolean ?: defaultValue

    override fun getString(key: String, defaultValue: String?): String? =
        values[key] as? String ?: defaultValue

    override fun getLong(key: String, defaultValue: Long): Long =
        values[key] as? Long ?: defaultValue

    override fun edit(block: (PushPrefsEditor) -> Unit) {
        val pending = linkedMapOf<String, Any>()
        val removed = linkedSetOf<String>()
        val editor =
            object : PushPrefsEditor {
                override fun putBoolean(key: String, value: Boolean) {
                    pending[key] = value
                    removed.remove(key)
                }

                override fun putString(key: String, value: String) {
                    pending[key] = value
                    removed.remove(key)
                }

                override fun putLong(key: String, value: Long) {
                    pending[key] = value
                    removed.remove(key)
                }

                override fun remove(key: String) {
                    pending.remove(key)
                    removed.add(key)
                }

                override fun apply() {
                    values.putAll(pending)
                    for (key in removed) values.remove(key)
                    onEdit((pending.keys + removed).toList())
                }
            }
        block(editor)
        editor.apply()
    }
}
