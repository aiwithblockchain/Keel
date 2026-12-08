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
    // A saved state means a recreate or a process restore: the WebView is
    // about to reload, so swallow back until the page is up again. A fresh
    // launch keeps today's behavior and still exits on back.
    if (savedInstanceState != null) KeelPlatform.armBackGuard()
    super.onCreate(savedInstanceState)
    KeelPlatform.attach(this)
  }

  override fun onPause() {
    // The outgoing instance can still receive the press while a recreate is in
    // flight; arm the shared guard from there too.
    if (isChangingConfigurations) KeelPlatform.armBackGuard()
    super.onPause()
  }

  @Suppress("DEPRECATION")
  override fun onBackPressed() {
    if (KeelPlatform.consumeBackWhileBooting()) return
    super.onBackPressed()
  }

  override fun onDestroy() {
    KeelPlatform.detach(this)
    super.onDestroy()
  }
}
