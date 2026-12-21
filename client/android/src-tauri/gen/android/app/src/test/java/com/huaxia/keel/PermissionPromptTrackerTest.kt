package com.huaxia.keel

import java.util.concurrent.CountDownLatch
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class PermissionPromptTrackerTest {
    private val notification = "android.permission.POST_NOTIFICATIONS"
    private val camera = "android.permission.CAMERA"

    @Test
    fun promptOutcomeRawSeparatesTimeoutFromUnavailableAndAnswered() {
        assertEquals(
            "timedOut|0",
            permissionRequestRaw(PermissionPromptOutcome.TimedOut) {
                error("timeout must not read permission state")
            },
        )
        assertEquals(
            "unknown|0",
            permissionRequestRaw(PermissionPromptOutcome.Unavailable) {
                error("unavailable must not read permission state")
            },
        )
        assertEquals(
            "denied|1",
            permissionRequestRaw(PermissionPromptOutcome.Answered(false)) { "denied|1" },
        )
        assertEquals(
            "granted|0",
            permissionRequestRaw(PermissionPromptOutcome.Answered(true)) { "granted|0" },
        )
    }

    @Test
    fun timedOutPromptKeepsALateMarkerAndConsumesItsLateAnswer() {
        val tracker = PermissionPromptTracker()
        val pending = tracker.start(notification) {}
        assertTrue(tracker.timeout(pending))

        val delivery = tracker.deliver(mapOf(notification to true))
        assertNotNull(delivery)
        assertEquals(notification, delivery!!.permissionName)
        assertTrue(delivery.granted)
        assertNull(delivery.pending)

        assertNull(
            "a late answer is consumed once",
            tracker.deliver(mapOf(notification to false)),
        )
    }

    @Test
    fun aResultThatClaimsTheSlotBeforeTimeoutIsStillDelivered() {
        val tracker = PermissionPromptTracker()
        val pending = tracker.start(notification) {}
        val delivery = tracker.deliver(mapOf(notification to false))
        assertNotNull(delivery)
        assertSame(pending, delivery!!.pending)
        assertFalse(
            "a claimed result must not turn the prompt into a late candidate",
            tracker.timeout(pending),
        )
        assertEquals(
            PermissionPromptOutcome.Answered(false),
            tracker.outcomeOf(pending),
        )
        assertNull(
            "a result already delivered is not a late answer",
            tracker.deliver(mapOf(notification to true)),
        )
    }

    @Test
    fun launchFailureIsUnavailableAndDoesNotArmALateMarker() {
        val tracker = PermissionPromptTracker()
        val pending = tracker.start(notification) {}
        assertTrue(tracker.fail(pending))
        assertEquals(PermissionPromptOutcome.Unavailable, tracker.outcomeOf(pending))
        assertNull(tracker.deliver(mapOf(notification to true)))
    }

    @Test
    fun aLateAnswerForAnotherPermissionDoesNotDisturbTheActivePrompt() {
        val tracker = PermissionPromptTracker()
        val timedOut = tracker.start(notification) {}
        assertTrue(tracker.timeout(timedOut))

        val active = tracker.start(camera) {}
        val late = tracker.deliver(mapOf(notification to true))
        assertNotNull(late)
        assertEquals(notification, late!!.permissionName)
        assertTrue(late.granted)
        assertNull(late.pending)

        val activeDelivery = tracker.deliver(mapOf(camera to false))
        assertNotNull(activeDelivery)
        assertEquals(camera, activeDelivery!!.permissionName)
        assertFalse(activeDelivery.granted)
        assertSame(active, activeDelivery.pending)
    }

    @Test
    fun repeatedRequestAfterTimeoutKeepsTheOldLateMarkerWhenTheNewLaunchFails() {
        val tracker = PermissionPromptTracker()
        val timedOut = tracker.start(notification) {}
        assertTrue(tracker.timeout(timedOut))

        val retry = tracker.start(notification) {}
        assertTrue(tracker.fail(retry))
        assertEquals(PermissionPromptOutcome.Unavailable, tracker.outcomeOf(retry))

        val late = tracker.deliver(mapOf(notification to true))
        assertNotNull("the first prompt's late answer must still be recorded", late)
        assertEquals(notification, late!!.permissionName)
        assertTrue(late.granted)
        assertNull(late.pending)
    }

    @Test
    fun repeatedRequestForTheSamePermissionMatchesTheNewActivePrompt() {
        val tracker = PermissionPromptTracker()
        val timedOut = tracker.start(notification) {}
        assertTrue(tracker.timeout(timedOut))

        val retry = tracker.start(notification) {}
        val delivery = tracker.deliver(mapOf(notification to true))
        assertNotNull(delivery)
        assertEquals(notification, delivery!!.permissionName)
        assertTrue(delivery.granted)
        assertSame(retry, delivery.pending)
        assertNull(
            "the late marker is consumed with the active prompt",
            tracker.deliver(mapOf(notification to false)),
        )
    }

    @Test
    fun aLateMarkerSurvivesAnotherPromptAndActivityRecreation() {
        val tracker = PermissionPromptTracker()
        val timedOut = tracker.start(notification) {}
        assertTrue(tracker.timeout(timedOut))

        // A recreated Activity registers a new launcher; the tracker keeps the
        // late marker while another permission prompt is active.
        val active = tracker.start(camera) {}
        val activeDelivery = tracker.deliver(mapOf(camera to true))
        assertNotNull(activeDelivery)
        assertSame(active, activeDelivery!!.pending)
        assertTrue(activeDelivery.granted)

        val late = tracker.deliver(mapOf(notification to false))
        assertNotNull("late answer still routes after recreation", late)
        assertEquals(notification, late!!.permissionName)
        assertFalse(late.granted)
        assertNull(late.pending)
    }

    @Test
    fun unrelatedPermissionAnswersAreIgnored() {
        val tracker = PermissionPromptTracker()
        val pending = tracker.start(notification) {}
        assertNull(tracker.deliver(mapOf(camera to true)))
        val delivery = tracker.deliver(mapOf(notification to true))
        assertNotNull(delivery)
        assertSame(pending, delivery!!.pending)
        assertTrue(delivery.granted)
    }

    @Test
    fun aConcurrentTimeoutAndResultProduceOneConsistentOutcome() {
        repeat(50) {
            val tracker = PermissionPromptTracker()
            val pending = tracker.start(notification) {}
            val start = CountDownLatch(1)
            var timedOut = false
            var delivery: PermissionPromptTracker.Delivery? = null
            val timeoutThread = Thread {
                start.await()
                timedOut = tracker.timeout(pending)
            }
            val resultThread = Thread {
                start.await()
                delivery = tracker.deliver(mapOf(notification to true))
            }
            timeoutThread.start()
            resultThread.start()
            start.countDown()
            timeoutThread.join(2_000)
            resultThread.join(2_000)

            val delivered = delivery
            assertNotNull(delivered)
            if (timedOut) {
                assertNull(delivered!!.pending)
                assertTrue(delivered.granted)
            } else {
                assertSame(pending, delivered!!.pending)
                assertTrue(delivered.granted)
                assertEquals(
                    PermissionPromptOutcome.Answered(true),
                    tracker.outcomeOf(pending),
                )
            }
        }
    }
}
