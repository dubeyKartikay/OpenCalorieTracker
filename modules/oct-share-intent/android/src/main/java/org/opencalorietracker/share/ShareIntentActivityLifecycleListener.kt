package org.opencalorietracker.share

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import expo.modules.core.interfaces.ReactActivityLifecycleListener

/**
 * Retains incoming ACTION_SEND / ACTION_SEND_MULTIPLE intents at the Activity lifecycle boundary
 * so shares arriving during startup (before React/Expo modules initialize) are never dropped.
 */
internal object ShareIntentQueue {
  private val lock = Any()
  private var stashedIntent: Intent? = null
  private var listener: ((Intent) -> Unit)? = null

  private fun isShareAction(intent: Intent?): Boolean {
    val action = try { intent?.action } catch (_: Throwable) { null } ?: return false
    return action == Intent.ACTION_SEND || action == Intent.ACTION_SEND_MULTIPLE
  }

  fun offer(intent: Intent?) {
    if (intent == null || !isShareAction(intent)) return
    val target: ((Intent) -> Unit)?
    synchronized(lock) {
      target = listener
      if (target == null) {
        stashedIntent = intent
      }
    }
    target?.invoke(intent)
  }

  fun attach(receiver: (Intent) -> Unit): Intent? {
    synchronized(lock) {
      listener = receiver
      val pending = stashedIntent
      stashedIntent = null
      return pending
    }
  }

  fun detach(receiver: (Intent) -> Unit) {
    synchronized(lock) {
      if (listener === receiver) {
        listener = null
      }
    }
  }

  fun takeStashed(): Intent? = synchronized(lock) {
    val pending = stashedIntent
    stashedIntent = null
    pending
  }
}

class ShareIntentActivityLifecycleListener : ReactActivityLifecycleListener {
  override fun onCreate(activity: Activity?, savedInstanceState: Bundle?) {
    ShareIntentQueue.offer(activity?.intent)
  }

  override fun onNewIntent(intent: Intent?): Boolean {
    ShareIntentQueue.offer(intent)
    // Return false so other Expo lifecycle listeners (such as expo-linking) still observe the intent.
    return false
  }
}
