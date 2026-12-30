package org.opencalorietracker.frameprobe

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.view.ViewTreeObserver
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView

class FrameProbeModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OctFrameProbe")
    View(FrameProbeView::class) {
      Prop("sample") { view: FrameProbeView, sample: String -> view.measure(sample) }
    }
  }
}

// This view's prop changes in the same Fabric mount as the measured result.
// React Native Android touch timestamps and uptimeMillis use the same clock.
class FrameProbeView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext), ViewTreeObserver.OnPreDrawListener {
  private var pending: String? = null
  private var lastSample = ""

  fun measure(sample: String) {
    if (sample.isEmpty() || sample == lastSample) return
    lastSample = sample
    if (pending != null) Log.w("OctFrame", "incomplete superseded")
    pending = sample
    if (isAttachedToWindow) schedule()
  }

  private fun schedule() {
    viewTreeObserver.removeOnPreDrawListener(this)
    viewTreeObserver.addOnPreDrawListener(this)
    invalidate()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (pending != null) schedule()
  }

  override fun onDetachedFromWindow() {
    viewTreeObserver.removeOnPreDrawListener(this)
    if (pending != null) Log.w("OctFrame", "incomplete detached")
    pending = null
    super.onDetachedFromWindow()
  }

  override fun onPreDraw(): Boolean {
    viewTreeObserver.removeOnPreDrawListener(this)
    val sample = pending ?: return true
    pending = null
    val (label, id, start) = sample.split(':')
    val up = start.toLongOrNull() ?: return true
    val draw = SystemClock.uptimeMillis() - up
    if (Build.VERSION.SDK_INT < 29 || !isHardwareAccelerated || draw < 0) {
      Log.w("OctFrame", "$label #$id incomplete unsupported")
      return true
    }
    viewTreeObserver.registerFrameCommitCallback {
      val elapsed = SystemClock.uptimeMillis() - up
      val status = if (elapsed >= 50) "MISS" else "OK"
      Log.i("OctFrame", "$label #$id release-to-frame ${elapsed}ms pre-draw ${draw}ms $status")
    }
    return true
  }
}
