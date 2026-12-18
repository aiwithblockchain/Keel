package com.huaxia.keel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelPushTest {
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
}
