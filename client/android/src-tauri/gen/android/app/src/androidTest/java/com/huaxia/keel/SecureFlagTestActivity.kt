package com.huaxia.keel

import android.os.Bundle
import androidx.activity.ComponentActivity

/** Minimal host mirroring MainActivity's secure replay ordering. */
class SecureFlagTestActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        KeelPlatform.restoreSecure(this)
        super.onCreate(savedInstanceState)
        KeelPlatform.attach(this)
    }

    override fun onDestroy() {
        KeelPlatform.detach(this)
        super.onDestroy()
    }
}
