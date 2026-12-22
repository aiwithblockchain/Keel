package com.huaxia.keel

import android.app.Activity
import android.view.WindowManager
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Instrumented confirmation that KeelPlatform.setSecure drives the live
 * window's FLAG_SECURE and that recreate/attach/background keep it while the
 * export preview is active.
 */
@RunWith(AndroidJUnit4::class)
class KeelPlatformSecureTest {
    @Before
    fun setUp() {
        KeelPlatform.resetSecureForTest()
    }

    @After
    fun tearDown() {
        KeelPlatform.resetSecureForTest()
    }

    private fun hasSecure(activity: Activity): Boolean =
        (activity.window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE) != 0

    @Test
    fun setSecureTogglesLiveWindowFlagAndFailsWithoutActivity() {
        assertFalse(
            "no attached Activity must fail closed",
            KeelPlatform.setSecure(true),
        )

        ActivityScenario.launch(SecureFlagTestActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                assertFalse(hasSecure(activity))
                assertTrue(KeelPlatform.setSecure(true))
                assertTrue(hasSecure(activity))
                assertTrue(KeelPlatform.setSecure(false))
                assertFalse(hasSecure(activity))
            }
        }
    }

    @Test
    fun finishingActivityRefusesSecureRequest() {
        ActivityScenario.launch(SecureFlagTestActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.finish()
                assertFalse(
                    "a finishing Activity must not report FLAG_SECURE success",
                    KeelPlatform.setSecure(true),
                )
                assertFalse(hasSecure(activity))
            }
        }
    }

    @Test
    fun recreateReplaysRememberedSecureTrueAndFalse() {
        ActivityScenario.launch(SecureFlagTestActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                assertTrue(KeelPlatform.setSecure(true))
                assertTrue(hasSecure(activity))
            }

            scenario.recreate()
            scenario.onActivity { activity ->
                assertTrue("recreated Activity must replay FLAG_SECURE", hasSecure(activity))
                assertTrue(KeelPlatform.setSecure(false))
                assertFalse(hasSecure(activity))
            }

            scenario.recreate()
            scenario.onActivity { activity ->
                assertFalse(
                    "a confirmed clear must not replay FLAG_SECURE after recreate",
                    hasSecure(activity),
                )
            }
        }
    }

    @Test
    fun backgroundPauseAndStopKeepSecureFlagUntilPreviewEnds() {
        ActivityScenario.launch(SecureFlagTestActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                assertTrue(KeelPlatform.setSecure(true))
                assertTrue(hasSecure(activity))
            }

            scenario.moveToState(Lifecycle.State.STARTED)
            scenario.onActivity { activity ->
                assertTrue("pause must keep FLAG_SECURE", hasSecure(activity))
            }

            scenario.moveToState(Lifecycle.State.CREATED)
            scenario.onActivity { activity ->
                assertTrue("stop must keep FLAG_SECURE", hasSecure(activity))
            }

            scenario.moveToState(Lifecycle.State.RESUMED)
            scenario.onActivity { activity ->
                assertTrue("resume must keep an active preview flag", hasSecure(activity))
                assertTrue(KeelPlatform.setSecure(false))
                assertFalse(hasSecure(activity))
            }
        }
    }
}
