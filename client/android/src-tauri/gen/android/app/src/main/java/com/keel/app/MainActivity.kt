package com.keel.app

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  /**
   * Late-added dispatcher callbacks win, so this one runs before Tauri's while
   * enabled. It stays disabled outside the boot window, where it must not
   * touch the WebView's own back handling.
   */
  private val backGuardCallback = object : OnBackPressedCallback(false) {
    override fun handleOnBackPressed() {
      // Enabled only while armed, so any press here lands during boot.
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    // Edge-to-edge delivers the IME inset instead of resizing the window;
    // KeelPlatform shrinks the content area by that inset. adjustResize keeps
    // the system from panning the window on top of that.
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    super.onCreate(savedInstanceState)
    // Registered after Tauri's own callbacks so it takes priority when enabled.
    onBackPressedDispatcher.addCallback(backGuardCallback)
    KeelPlatform.bindBackCallback(backGuardCallback)
    // A saved state means a recreate or a process restore: the WebView is
    // about to reload, so swallow back until the page is up again. A fresh
    // launch keeps today's behavior and still exits on back.
    if (savedInstanceState != null) {
      KeelPlatform.armBackGuard()
    } else {
      KeelPlatform.resetBackGuard()
    }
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
    // Legacy (pre-API 35) path; newer systems dispatch through the callback.
    if (KeelPlatform.consumeBackWhileBooting()) return
    super.onBackPressed()
  }

  override fun onDestroy() {
    KeelPlatform.unbindBackCallback(backGuardCallback)
    KeelPlatform.detach(this)
    super.onDestroy()
  }
}
