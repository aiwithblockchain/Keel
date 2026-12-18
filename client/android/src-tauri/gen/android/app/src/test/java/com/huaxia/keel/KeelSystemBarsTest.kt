package com.huaxia.keel

import android.content.res.Configuration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeelSystemBarsTest {
    private val navy = 0xFF0B1220.toInt()
    private val background = 0xFFF4F8F7.toInt()

    @Test
    fun darkSurfaceSelectsLightIconsAndLightSurfaceDarkIcons() {
        assertEquals(SystemBarTone.DarkSurfaceLightIcons, systemBarTone(true))
        assertEquals(SystemBarTone.LightSurfaceDarkIcons, systemBarTone(false))
    }

    @Test
    fun dayNightConfigurationPicksTheInitialSurface() {
        assertTrue(effectiveSystemBarDark(null, Configuration.UI_MODE_NIGHT_YES))
        assertFalse(effectiveSystemBarDark(null, Configuration.UI_MODE_NIGHT_NO))
    }

    @Test
    fun runtimeStyleWinsOverConfigurationAsAFixedSurface() {
        assertTrue(effectiveSystemBarDark(true, Configuration.UI_MODE_NIGHT_NO))
        assertFalse(effectiveSystemBarDark(false, Configuration.UI_MODE_NIGHT_YES))
    }

    @Test
    fun recreatedActivityRestoresTheRememberedRuntimeStyle() {
        // A fixed dark surface requested before recreate must come back dark
        // even when the new Activity is configured in light mode.
        val decision = decideSystemBarRequest(true, hasActivity = false)
        assertFalse(decision.applyNow)
        assertEquals(true, decision.requestedDark)
        assertTrue(
            effectiveSystemBarDark(decision.requestedDark, Configuration.UI_MODE_NIGHT_NO),
        )
        // Once an Activity is attached the same request applies immediately.
        assertTrue(decideSystemBarRequest(false, hasActivity = true).applyNow)
    }

    @Test
    fun requestWithoutActivityIsRememberedUntilNextApply() {
        val decision = decideSystemBarRequest(false, hasActivity = false)
        assertFalse(decision.applyNow)
        assertEquals(false, decision.requestedDark)
        // Next Activity on a night config still keeps the remembered light style.
        assertFalse(
            effectiveSystemBarDark(decision.requestedDark, Configuration.UI_MODE_NIGHT_YES),
        )
    }

    @Test
    fun windowBackgroundIsNavyForDarkSurfaceAndLightForLightSurface() {
        // dark=false always uses the fixed #F4F8F7 backdrop, even if uiMode is night.
        assertEquals(navy, systemBarBackgroundArgb(true, navy, background))
        assertEquals(background, systemBarBackgroundArgb(false, navy, background))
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
