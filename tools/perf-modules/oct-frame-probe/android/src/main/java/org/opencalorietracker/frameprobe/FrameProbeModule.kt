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

private data class PendingSample(val label: String, val id: String, val up: Long)

// This view's prop changes in the same Fabric mount as the measured result.
// React Native Android touch timestamps and uptimeMillis use the same clock.
class FrameProbeView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext), ViewTreeObserver.OnPreDrawListener {
  private var pending: PendingSample? = null
  private var lastSample = ""

  private fun parseSample(raw: String): PendingSample? {
    val parts = raw.split(':')
    if (parts.size != 3) return null
    val label = parts[0]
    val id = parts[1]
    val up = parts[2].toLongOrNull() ?: return null
    if (label.isEmpty() || id.toLongOrNull() == null || up < 0) return null
    return PendingSample(label, id, up)
  }

  private fun cancelPending(reason: String) {
    viewTreeObserver.removeOnPreDrawListener(this)
    val previous = pending ?: return
    pending = null
    Log.w("OctFrame", "${previous.label} #${previous.id} incomplete $reason")
  }

  fun measure(sample: String) {
    if (sample.isEmpty()) {
      lastSample = ""
      cancelPending("cancelled")
      return
    }
    if (sample == lastSample) return
    val parsed = parseSample(sample)
    if (parsed == null) {
      lastSample = ""
      cancelPending("superseded")
      Log.w("OctFrame", "incomplete malformed")
      return
    }
    lastSample = sample
    cancelPending("superseded")
    pending = parsed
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
    cancelPending("detached")
    super.onDetachedFromWindow()
  }

  override fun onPreDraw(): Boolean {
    viewTreeObserver.removeOnPreDrawListener(this)
    val sample = pending ?: return true
    pending = null
    val draw = SystemClock.uptimeMillis() - sample.up
    if (Build.VERSION.SDK_INT < 29 || !isHardwareAccelerated || draw < 0) {
      Log.w("OctFrame", "${sample.label} #${sample.id} incomplete unsupported")
      return true
    }
    viewTreeObserver.registerFrameCommitCallback {
      val elapsed = SystemClock.uptimeMillis() - sample.up
      val status = if (elapsed >= 50) "MISS" else "OK"
      Log.i("OctFrame", "${sample.label} #${sample.id} release-to-frame ${elapsed}ms pre-draw ${draw}ms $status")
    }
    return true
  }
}
