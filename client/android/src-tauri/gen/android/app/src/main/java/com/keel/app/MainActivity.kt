package com.keel.app

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    KeelPlatform.attach(this)
  }

  override fun onDestroy() {
    KeelPlatform.detach(this)
    super.onDestroy()
  }
}
