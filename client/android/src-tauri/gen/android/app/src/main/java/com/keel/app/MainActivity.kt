package com.keel.app

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    // Edge-to-edge delivers the IME inset instead of resizing the window;
    // KeelPlatform shrinks the content area by that inset. adjustResize keeps
    // the system from panning the window on top of that.
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    super.onCreate(savedInstanceState)
    KeelPlatform.attach(this)
  }

  override fun onDestroy() {
    KeelPlatform.detach(this)
    super.onDestroy()
  }
}
