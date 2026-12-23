package com.huaxia.keel

import android.content.res.Configuration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelSystemBarsTest {
    private val navy = 0xFF0B1220.toInt()
    private val background = 0xFFFFFFFF.toInt()

    @Test
    fun darkSurfaceSelectsLightIconsAndLightSurfaceDarkIcons() {
        assertEquals(SystemBarTone.DarkSurfaceLightIcons, systemBarTone(true))
        assertEquals(SystemBarTone.LightSurfaceDarkIcons, systemBarTone(false))
    }

    @Test
    fun switchOffWithoutRequestPinsDarkInDayAndNight() {
        assertTrue(
            effectiveSystemBarDark(
                requestedDark = null,
                uiMode = Configuration.UI_MODE_NIGHT_YES,
                appearanceEnabled = false,
            ),
        )
        assertTrue(
            effectiveSystemBarDark(
                requestedDark = null,
                uiMode = Configuration.UI_MODE_NIGHT_NO,
                appearanceEnabled = false,
            ),
        )
    }

    @Test
    fun switchOnWithoutRequestFollowsUiMode() {
        assertTrue(
            effectiveSystemBarDark(
                requestedDark = null,
                uiMode = Configuration.UI_MODE_NIGHT_YES,
                appearanceEnabled = true,
            ),
        )
        assertFalse(
            effectiveSystemBarDark(
                requestedDark = null,
                uiMode = Configuration.UI_MODE_NIGHT_NO,
                appearanceEnabled = true,
            ),
        )
    }

    @Test
    fun runtimeStyleWinsOverSwitchAndConfiguration() {
        assertTrue(
            effectiveSystemBarDark(
                requestedDark = true,
                uiMode = Configuration.UI_MODE_NIGHT_NO,
                appearanceEnabled = false,
            ),
        )
        assertFalse(
            effectiveSystemBarDark(
                requestedDark = false,
                uiMode = Configuration.UI_MODE_NIGHT_YES,
                appearanceEnabled = false,
            ),
        )
        assertTrue(
            effectiveSystemBarDark(
                requestedDark = true,
                uiMode = Configuration.UI_MODE_NIGHT_NO,
                appearanceEnabled = true,
            ),
        )
        assertFalse(
            effectiveSystemBarDark(
                requestedDark = false,
                uiMode = Configuration.UI_MODE_NIGHT_YES,
                appearanceEnabled = true,
            ),
        )
    }

    @Test
    fun recreatedActivityRestoresTheRememberedRuntimeStyle() {
        // A fixed dark surface requested before recreate must come back dark
        // even when the new Activity is configured in light mode.
        val decision = decideSystemBarRequest(true, hasActivity = false)
        assertFalse(decision.applyNow)
        assertEquals(true, decision.requestedDark)
        assertTrue(
            effectiveSystemBarDark(
                requestedDark = decision.requestedDark,
                uiMode = Configuration.UI_MODE_NIGHT_NO,
                appearanceEnabled = false,
            ),
        )
        // Once an Activity is attached the same request applies immediately.
        assertTrue(decideSystemBarRequest(false, hasActivity = true).applyNow)
    }

    @Test
    fun requestWithoutActivityIsRememberedUntilNextApply() {
        val decision = decideSystemBarRequest(false, hasActivity = false)
        assertFalse(decision.applyNow)
        assertEquals(false, decision.requestedDark)
        // The remembered request wins even when the hidden switch would pin dark.
        assertFalse(
            effectiveSystemBarDark(
                requestedDark = decision.requestedDark,
                uiMode = Configuration.UI_MODE_NIGHT_YES,
                appearanceEnabled = false,
            ),
        )
    }

    @Test
    fun windowBackgroundIsNavyForDarkSurfaceAndLightForLightSurface() {
        // dark=false always uses the fixed #FFFFFF backdrop, even if uiMode is night.
        assertEquals(navy, systemBarBackgroundArgb(true, navy, background))
        assertEquals(background, systemBarBackgroundArgb(false, navy, background))
    }

    @Test
    fun webViewInitialBackgroundFollowsEffectiveTheme() {
        // System light + switch on + no request -> light backdrop.
        assertEquals(
            background,
            webViewInitialBackgroundArgb(
                requestedDark = null,
                uiMode = Configuration.UI_MODE_NIGHT_NO,
                appearanceEnabled = true,
                keelNavy = navy,
                keelLightBackground = background,
            ),
        )
        // System dark + switch on + no request -> navy backdrop.
        assertEquals(
            navy,
            webViewInitialBackgroundArgb(
                requestedDark = null,
                uiMode = Configuration.UI_MODE_NIGHT_YES,
                appearanceEnabled = true,
                keelNavy = navy,
                keelLightBackground = background,
            ),
        )
        // A remembered runtime request wins over uiMode and the switch.
        assertEquals(
            background,
            webViewInitialBackgroundArgb(
                requestedDark = false,
                uiMode = Configuration.UI_MODE_NIGHT_YES,
                appearanceEnabled = false,
                keelNavy = navy,
                keelLightBackground = background,
            ),
        )
        assertEquals(
            navy,
            webViewInitialBackgroundArgb(
                requestedDark = true,
                uiMode = Configuration.UI_MODE_NIGHT_NO,
                appearanceEnabled = true,
                keelNavy = navy,
                keelLightBackground = background,
            ),
        )
        // Switch off pins dark even when the system is light.
        assertEquals(
            navy,
            webViewInitialBackgroundArgb(
                requestedDark = null,
                uiMode = Configuration.UI_MODE_NIGHT_NO,
                appearanceEnabled = false,
                keelNavy = navy,
                keelLightBackground = background,
            ),
        )
    }

    @Test
    fun repeatedIdenticalStyleIsIdempotentButAChangedBackgroundOrToneApplies() {
        val dark = AppliedSystemBars(true, navy)
        assertTrue(shouldApplySystemBars(null, dark))
        assertFalse(shouldApplySystemBars(dark, AppliedSystemBars(true, navy)))

        val light = AppliedSystemBars(false, background)
        assertTrue(shouldApplySystemBars(dark, light))
        assertFalse(shouldApplySystemBars(light, AppliedSystemBars(false, background)))

        // UiMode/resource change can alter the theme background for the same tone.
        val nightThemeLightTone = AppliedSystemBars(false, navy)
        assertTrue(shouldApplySystemBars(light, nightThemeLightTone))
    }
}
