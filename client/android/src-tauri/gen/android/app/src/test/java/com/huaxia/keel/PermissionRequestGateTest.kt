package com.huaxia.keel

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PermissionRequestGateTest {
    @Test
    fun onlyTheHolderEntersWhileTheGateIsHeld() {
        val gate = PermissionRequestGate()
        assertTrue(gate.tryEnter(1_000))

        var secondEntered: Boolean? = null
        val second = Thread { secondEntered = gate.tryEnter(100) }
        second.start()
        second.join(2_000)

        assertFalse("a held gate must refuse a second thread", secondEntered ?: true)
        gate.leave()
    }

    @Test
    fun aReleasedGateAdmitsTheNextRequest() {
        val gate = PermissionRequestGate()
        assertTrue(gate.tryEnter(1_000))
        gate.leave()

        assertTrue("the request after a finished one may enter", gate.tryEnter(1_000))
        gate.leave()
    }

    @Test
    fun waitingPastTheTimeoutReturnsFalse() {
        val gate = PermissionRequestGate()
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        val holder = Thread {
            gate.tryEnter(1_000)
            held.countDown()
            release.await(2, TimeUnit.SECONDS)
            gate.leave()
        }
        holder.start()
        assertTrue(held.await(2, TimeUnit.SECONDS))

        assertFalse(gate.tryEnter(50))

        release.countDown()
        holder.join(2_000)
        assertTrue(gate.tryEnter(1_000))
        gate.leave()
    }

    @Test
    fun aWaitingThreadEntersAfterTheHolderReleases() {
        // A request still waiting when the first dialog settles enters right
        // away instead of being turned away by the release.
        val gate = PermissionRequestGate()
        assertTrue(gate.tryEnter(1_000))

        var secondEntered: Boolean? = null
        val entered = CountDownLatch(1)
        val second = Thread {
            secondEntered = gate.tryEnter(2_000)
            entered.countDown()
            if (secondEntered == true) {
                gate.leave()
            }
        }
        second.start()
        // Let the waiter block on the lock before the holder lets go.
        Thread.sleep(100)
        gate.leave()

        assertTrue(entered.await(2, TimeUnit.SECONDS))
        assertEquals(true, secondEntered)
        second.join(1_000)
    }

    @Test
    fun anInterruptedWaitFailsAndRestoresTheFlag() {
        val gate = PermissionRequestGate()
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        val holder = Thread {
            gate.tryEnter(1_000)
            held.countDown()
            release.await(2, TimeUnit.SECONDS)
            gate.leave()
        }
        holder.start()
        assertTrue(held.await(2, TimeUnit.SECONDS))

        Thread.currentThread().interrupt()
        assertFalse("an interrupted wait must not enter", gate.tryEnter(100))
        assertTrue("the interrupt flag is restored for the caller", Thread.interrupted())

        release.countDown()
        holder.join(2_000)
    }

    @Test
    fun theHolderCannotReenterTwice() {
        val gate = PermissionRequestGate()
        assertTrue(gate.tryEnter(1_000))
        assertFalse("a semaphore has no reentrancy", gate.tryEnter(100))
        gate.leave()
    }

    @Test
    fun aBusyGateIssuesNoSecondRequest() {
        val gate = PermissionRequestGate()
        var requests = 0
        // Production pattern: a request is issued only while holding the gate.
        fun prompt(): Boolean {
            if (!gate.tryEnter(50)) {
                return false
            }
            try {
                requests += 1
                return true
            } finally {
                gate.leave()
            }
        }

        assertTrue(gate.tryEnter(1_000))
        requests += 1 // the first dialog is up; its worker is still waiting
        assertFalse("a busy gate must refuse the second caller", prompt())
        assertEquals(1, requests)
        gate.leave()

        assertTrue("the retry after the first settles goes through", prompt())
        assertEquals(2, requests)
    }
}
