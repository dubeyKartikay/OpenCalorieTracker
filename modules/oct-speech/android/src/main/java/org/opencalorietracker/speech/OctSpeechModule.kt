package org.opencalorietracker.speech

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import expo.modules.interfaces.permissions.Permissions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger

class OctSpeechModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val sessionCounter = AtomicInteger(0)

  private var recognizer: SpeechRecognizer? = null
  private var activeSessionId: Int = 0
  private var sessionActive: Boolean = false
  private var isListening: Boolean = false
  private var segmentInFlight: Boolean = false
  private var userStoppedSessionId: Int = 0
  private var readyForSpeech: Boolean = false
  private var lastEmittedState: String = ""
  private var isActivityInForeground: Boolean = true

  private var sessionLocale: String = Locale.getDefault().toLanguageTag()
  private var useOnDeviceForSession: Boolean = false
  private var preferOfflineForSession: Boolean = false
  private var segmentedModeForSession: Boolean = false

  private var committedTranscript: String = ""
  private var lastPartialTranscript: String? = null
  private var segmentStartedAtMs: Long = 0L
  private var readyAtMs: Long = 0L
  private var endOfSpeechAtMs: Long = 0L
  private var becameReadyInSegment: Boolean = false
  private var hadTranscriptInSegment: Boolean = false
  private var consecutiveRapidEmptyErrors: Int = 0
  private var consecutiveRecognizerErrors: Int = 0
  private var consecutiveNetworkErrors: Int = 0

  private var stopTimeoutRunnable: Runnable? = null
  private var restartRunnable: Runnable? = null

  private fun requireContext(): Context =
    appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private fun isStandardAvailable(context: Context): Boolean =
    SpeechRecognizer.isRecognitionAvailable(context)

  private fun isOnDeviceAvailable(context: Context): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
      SpeechRecognizer.isOnDeviceRecognitionAvailable(context)

  private fun runOnMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) block()
    else mainHandler.post(block)
  }

  private fun allocateSessionId(requested: Int?): Int {
    if (requested != null && requested > 0) {
      sessionCounter.updateAndGet { current -> maxOf(current, requested) }
      return requested
    }
    return sessionCounter.incrementAndGet()
  }

  private fun clearStopTimeoutLocked() {
    val runnable = stopTimeoutRunnable
    stopTimeoutRunnable = null
    if (runnable != null) {
      mainHandler.removeCallbacks(runnable)
    }
  }

  private fun clearRestartLocked() {
    val runnable = restartRunnable
    restartRunnable = null
    if (runnable != null) {
      mainHandler.removeCallbacks(runnable)
    }
  }

  private fun destroyRecognizerOnlyLocked() {
    segmentInFlight = false
    readyForSpeech = false
    val current = recognizer
    recognizer = null
    if (current != null) {
      try {
        current.cancel()
      } catch (_: Throwable) {
      }
      try {
        current.destroy()
      } catch (_: Throwable) {
      }
    }
  }

  private fun teardownSessionLocked() {
    clearStopTimeoutLocked()
    clearRestartLocked()
    sessionActive = false
    isListening = false
    readyForSpeech = false
    lastEmittedState = ""
    committedTranscript = ""
    lastPartialTranscript = null
    readyAtMs = 0L
    endOfSpeechAtMs = 0L
    becameReadyInSegment = false
    hadTranscriptInSegment = false
    consecutiveRapidEmptyErrors = 0
    consecutiveRecognizerErrors = 0
    consecutiveNetworkErrors = 0
    destroyRecognizerOnlyLocked()
  }

  private fun emitState(state: String, sessionId: Int) {
    lastEmittedState = state
    sendEvent("onSpeechState", mapOf("state" to state, "sessionId" to sessionId))
  }

  private fun buildRecognitionIntent(): Intent =
    Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
      putExtra(RecognizerIntent.EXTRA_LANGUAGE, sessionLocale)
      putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
      putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
      // Keep the stream open across natural pauses; dictation only ends when the user stops.
      putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 60_000L)
      putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 60_000L)
      if (segmentedModeForSession && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        putExtra(
          RecognizerIntent.EXTRA_SEGMENTED_SESSION,
          RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS,
        )
      }
      if (preferOfflineForSession || useOnDeviceForSession) {
        putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
      }
    }

  private fun commitSegmentTextLocked(sessionId: Int, segmentText: String?): Boolean {
    val merged = SpeechSignalMapper.mergeTranscript(committedTranscript, segmentText)
    lastPartialTranscript = null
    if (merged.isEmpty() || merged == committedTranscript) return false
    committedTranscript = merged
    sendEvent("onSpeechResult", mapOf("text" to committedTranscript, "sessionId" to sessionId))
    return true
  }

  private fun createRecognizerInstanceLocked(context: Context, sessionId: Int): SpeechRecognizer {
    val instance = if (useOnDeviceForSession && isOnDeviceAvailable(context) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
    } else {
      SpeechRecognizer.createSpeechRecognizer(context)
    }
    instance.setRecognitionListener(createRecognitionListener(context, sessionId))
    recognizer = instance
    return instance
  }

  private fun startSegmentLocked(context: Context, sessionId: Int, recreateRecognizer: Boolean) {
    if (
      activeSessionId != sessionId ||
      !sessionActive ||
      !isListening ||
      !isActivityInForeground ||
      userStoppedSessionId == sessionId
    ) {
      return
    }
    if (recreateRecognizer) {
      destroyRecognizerOnlyLocked()
    }
    val instance = recognizer ?: createRecognizerInstanceLocked(context, sessionId)
    lastPartialTranscript = null
    becameReadyInSegment = false
    hadTranscriptInSegment = false
    readyForSpeech = false
    readyAtMs = 0L
    endOfSpeechAtMs = 0L
    segmentStartedAtMs = SystemClock.elapsedRealtime()
    segmentInFlight = true
    instance.startListening(buildRecognitionIntent())
  }

  private fun scheduleRestartLocked(
    context: Context,
    sessionId: Int,
    delayMs: Long,
    recreateRecognizer: Boolean,
  ) {
    clearRestartLocked()
    readyForSpeech = false
    if (lastEmittedState != "starting") {
      // Expose the brief non-ready handoff while keeping the voice dock visible ('starting').
      emitState("starting", sessionId)
    }
    val runnable = Runnable {
      restartRunnable = null
      if (
        activeSessionId != sessionId ||
        !sessionActive ||
        !isListening ||
        !isActivityInForeground ||
        userStoppedSessionId == sessionId
      ) {
        return@Runnable
      }
      try {
        startSegmentLocked(context, sessionId, recreateRecognizer)
      } catch (error: Throwable) {
        teardownSessionLocked()
        sendEvent(
          "onSpeechError",
          mapOf(
            "code" to SpeechSignalMapper.ERROR_CLIENT,
            "message" to (error.message ?: "Voice dictation stopped unexpectedly."),
            "recoverable" to true,
            "sessionId" to sessionId,
          ),
        )
        emitState("ended", sessionId)
      }
    }
    restartRunnable = runnable
    if (delayMs <= 0L) {
      mainHandler.post(runnable)
    } else {
      mainHandler.postDelayed(runnable, delayMs)
    }
  }

  private fun createRecognitionListener(context: Context, sessionId: Int): RecognitionListener =
    object : RecognitionListener {
      override fun onReadyForSpeech(params: Bundle?) {
        if (activeSessionId != sessionId || !sessionActive || !isListening || !segmentInFlight) return
        becameReadyInSegment = true
        readyAtMs = SystemClock.elapsedRealtime()
        if (!readyForSpeech) {
          readyForSpeech = true
          emitState("listening", sessionId)
        }
      }

      override fun onBeginningOfSpeech() {}

      override fun onRmsChanged(rmsdB: Float) {
        if (activeSessionId != sessionId || !sessionActive || !isListening || !segmentInFlight) return
        sendEvent(
          "onSpeechVolume",
          mapOf("level" to SpeechSignalMapper.normalizeRmsDb(rmsdB), "sessionId" to sessionId),
        )
      }

      override fun onBufferReceived(buffer: ByteArray?) {}

      override fun onEndOfSpeech() {
        if (activeSessionId != sessionId || !sessionActive) return
        if (endOfSpeechAtMs == 0L) {
          endOfSpeechAtMs = SystemClock.elapsedRealtime()
        }
        sendEvent("onSpeechVolume", mapOf("level" to 0.0, "sessionId" to sessionId))
      }

      override fun onError(error: Int) {
        if (activeSessionId != sessionId || !segmentInFlight) return
        segmentInFlight = false
        val stoppedByUser = userStoppedSessionId == sessionId

        // Preserve any spoken partial words from the interrupted segment.
        if (commitSegmentTextLocked(sessionId, lastPartialTranscript)) {
          hadTranscriptInSegment = true
        }

        if (stoppedByUser) {
          teardownSessionLocked()
          emitState("ended", sessionId)
          return
        }

        if (!sessionActive || !isListening || !isActivityInForeground) {
          teardownSessionLocked()
          emitState("ended", sessionId)
          return
        }

        val now = SystemClock.elapsedRealtime()
        val elapsedMs = (now - segmentStartedAtMs).coerceAtLeast(0L)
        val captureEndMs = if (endOfSpeechAtMs > 0L) endOfSpeechAtMs else now
        val readyDurationMs = if (becameReadyInSegment && readyAtMs > 0L) {
          (captureEndMs - readyAtMs).coerceAtLeast(0L)
        } else {
          0L
        }
        val decision = SpeechSignalMapper.decideErrorRecovery(
          code = error,
          segmentDurationMs = elapsedMs,
          readyDurationMs = readyDurationMs,
          becameReadyInSegment = becameReadyInSegment,
          hadTranscriptInSegment = hadTranscriptInSegment,
          consecutiveRapidEmptyErrors = consecutiveRapidEmptyErrors,
          consecutiveRecognizerErrors = consecutiveRecognizerErrors,
          consecutiveNetworkErrors = consecutiveNetworkErrors,
          usingOnDevice = useOnDeviceForSession,
          onDeviceAvailable = isOnDeviceAvailable(context),
          usingSegmentedMode = segmentedModeForSession,
        )
        consecutiveRapidEmptyErrors = decision.nextRapidEmptyErrors
        consecutiveRecognizerErrors = decision.nextRecognizerErrors
        consecutiveNetworkErrors = decision.nextNetworkErrors

        if (decision.shouldRestart) {
          if (decision.disableSegmentedMode) {
            segmentedModeForSession = false
          }
          if (decision.switchToOnDevice) {
            useOnDeviceForSession = true
          }
          if (decision.recreateRecognizer) {
            destroyRecognizerOnlyLocked()
          }
          scheduleRestartLocked(
            context = context,
            sessionId = sessionId,
            delayMs = decision.delayMs,
            recreateRecognizer = decision.recreateRecognizer,
          )
          return
        }

        teardownSessionLocked()
        val mapped = SpeechSignalMapper.mapError(error)
        sendEvent(
          "onSpeechError",
          mapOf(
            "code" to error,
            "message" to mapped.message,
            "recoverable" to mapped.recoverable,
            "sessionId" to sessionId,
          ),
        )
        emitState("ended", sessionId)
      }

      override fun onSegmentResults(segmentResults: Bundle) {
        if (activeSessionId != sessionId || !segmentInFlight) return
        val text = SpeechSignalMapper.pickTranscript(
          segmentResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION),
        ) ?: lastPartialTranscript
        if (text != null) {
          commitSegmentTextLocked(sessionId, text)
          hadTranscriptInSegment = true
          consecutiveRapidEmptyErrors = 0
          consecutiveRecognizerErrors = 0
          consecutiveNetworkErrors = 0
        }
      }

      override fun onEndOfSegmentedSession() {
        if (activeSessionId != sessionId || !segmentInFlight) return
        segmentInFlight = false
        val stoppedByUser = userStoppedSessionId == sessionId
        val committed = commitSegmentTextLocked(sessionId, lastPartialTranscript)
        if (committed) {
          hadTranscriptInSegment = true
        }
        val now = SystemClock.elapsedRealtime()
        val captureEndMs = if (endOfSpeechAtMs > 0L) endOfSpeechAtMs else now
        val readyDurationMs = if (becameReadyInSegment && readyAtMs > 0L) {
          (captureEndMs - readyAtMs).coerceAtLeast(0L)
        } else {
          0L
        }
        if (hadTranscriptInSegment) {
          consecutiveRapidEmptyErrors = 0
          consecutiveRecognizerErrors = 0
          consecutiveNetworkErrors = 0
        } else if (becameReadyInSegment && readyDurationMs >= SpeechSignalMapper.HEALTHY_READY_WINDOW_MS) {
          consecutiveRecognizerErrors = 0
        }

        if (stoppedByUser || !sessionActive || !isListening || !isActivityInForeground) {
          teardownSessionLocked()
          emitState("ended", sessionId)
          return
        }

        scheduleRestartLocked(
          context = context,
          sessionId = sessionId,
          delayMs = 0L,
          recreateRecognizer = false,
        )
      }

      override fun onResults(results: Bundle?) {
        if (activeSessionId != sessionId || !segmentInFlight) return
        segmentInFlight = false
        val stoppedByUser = userStoppedSessionId == sessionId
        val text = SpeechSignalMapper.pickTranscript(
          results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION),
        ) ?: lastPartialTranscript

        if (text != null) {
          commitSegmentTextLocked(sessionId, text)
          hadTranscriptInSegment = true
          consecutiveRapidEmptyErrors = 0
          consecutiveRecognizerErrors = 0
          consecutiveNetworkErrors = 0
        } else {
          val now = SystemClock.elapsedRealtime()
          val captureEndMs = if (endOfSpeechAtMs > 0L) endOfSpeechAtMs else now
          val readyDurationMs = if (becameReadyInSegment && readyAtMs > 0L) {
            (captureEndMs - readyAtMs).coerceAtLeast(0L)
          } else {
            0L
          }
          if (becameReadyInSegment && readyDurationMs >= SpeechSignalMapper.HEALTHY_READY_WINDOW_MS) {
            consecutiveRecognizerErrors = 0
          }
        }

        if (stoppedByUser || !sessionActive || !isListening || !isActivityInForeground) {
          teardownSessionLocked()
          emitState("ended", sessionId)
          return
        }

        // Provider completed a single-utterance request; restart immediately without auto-ending.
        scheduleRestartLocked(
          context = context,
          sessionId = sessionId,
          delayMs = 0L,
          recreateRecognizer = false,
        )
      }

      override fun onPartialResults(partialResults: Bundle?) {
        if (activeSessionId != sessionId || !sessionActive || !isListening || !segmentInFlight) return
        val text = SpeechSignalMapper.pickTranscript(
          partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION),
        ) ?: return
        hadTranscriptInSegment = true
        consecutiveRapidEmptyErrors = 0
        consecutiveRecognizerErrors = 0
        consecutiveNetworkErrors = 0
        lastPartialTranscript = text
        val cumulative = SpeechSignalMapper.mergeTranscript(committedTranscript, text)
        sendEvent("onSpeechPartial", mapOf("text" to cumulative, "sessionId" to sessionId))
      }

      override fun onEvent(eventType: Int, params: Bundle?) {}
    }

  override fun definition() = ModuleDefinition {
    Name("OctSpeech")

    Events(
      "onSpeechState",
      "onSpeechVolume",
      "onSpeechPartial",
      "onSpeechResult",
      "onSpeechError",
    )

    Function("getCapability") {
      val context = appContext.reactContext
      if (context == null) {
        mapOf(
          "available" to false,
          "onDeviceAvailable" to false,
          "platform" to "android",
          "reason" to "App context unavailable.",
        )
      } else {
        val standard = isStandardAvailable(context)
        val onDevice = isOnDeviceAvailable(context)
        val available = standard || onDevice
        mapOf(
          "available" to available,
          "onDeviceAvailable" to onDevice,
          "platform" to "android",
          "reason" to if (available) null else "No Android speech recognition service is installed on this device.",
        )
      }
    }

    AsyncFunction("getPermissionAsync") {
      val context = requireContext()
      ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
    }

    AsyncFunction("requestPermissionAsync") { promise: Promise ->
      Permissions.askForPermissionsWithPermissionsManager(
        appContext.permissions,
        promise,
        Manifest.permission.RECORD_AUDIO,
      )
    }

    AsyncFunction("startListeningAsync") { options: Map<String, Any?>?, promise: Promise ->
      val context = requireContext()
      if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
        promise.reject("E_PERMISSION", "Microphone permission is required for voice dictation.", null)
        return@AsyncFunction
      }
      val standard = isStandardAvailable(context)
      val onDevice = isOnDeviceAvailable(context)
      if (!standard && !onDevice) {
        promise.reject("E_UNAVAILABLE", "No Android speech recognition service is available on this device.", null)
        return@AsyncFunction
      }
      val locale = (options?.get("locale") as? String)?.takeIf { it.isNotBlank() }
        ?: Locale.getDefault().toLanguageTag()
      val preferOffline = (options?.get("preferOffline") as? Boolean) == true
      val requestedSessionId = (options?.get("sessionId") as? Number)?.toInt()

      runOnMain {
        if (!isActivityInForeground) {
          promise.reject("E_BACKGROUND", "Voice dictation can only start while the app is open.", null)
          return@runOnMain
        }
        try {
          teardownSessionLocked()
          val sessionId = allocateSessionId(requestedSessionId)
          activeSessionId = sessionId
          userStoppedSessionId = 0
          sessionLocale = locale
          preferOfflineForSession = preferOffline
          useOnDeviceForSession = (preferOffline || !standard) && onDevice
          segmentedModeForSession = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
          sessionActive = true
          isListening = true
          readyForSpeech = false
          committedTranscript = ""
          lastPartialTranscript = null
          consecutiveRapidEmptyErrors = 0
          consecutiveRecognizerErrors = 0
          consecutiveNetworkErrors = 0

          emitState("starting", sessionId)
          startSegmentLocked(context, sessionId, recreateRecognizer = true)
          promise.resolve(mapOf("sessionId" to sessionId))
        } catch (error: Throwable) {
          teardownSessionLocked()
          promise.reject("E_START_FAILED", error.message ?: "Could not start voice dictation.", error)
        }
      }
    }

    AsyncFunction("stopListeningAsync") { targetSessionId: Int?, promise: Promise ->
      runOnMain {
        val sessionId = activeSessionId
        if (targetSessionId != null && targetSessionId > 0 && sessionId != targetSessionId) {
          promise.resolve(null)
          return@runOnMain
        }
        if (sessionActive) {
          clearRestartLocked()
          isListening = false
          userStoppedSessionId = sessionId
          val current = recognizer
          if (current != null && segmentInFlight) {
            try {
              current.stopListening()
              clearStopTimeoutLocked()
              val timeout = Runnable {
                if (activeSessionId == sessionId && sessionActive) {
                  commitSegmentTextLocked(sessionId, lastPartialTranscript)
                  teardownSessionLocked()
                  emitState("ended", sessionId)
                }
              }
              stopTimeoutRunnable = timeout
              mainHandler.postDelayed(timeout, 900L)
            } catch (_: Throwable) {
              commitSegmentTextLocked(sessionId, lastPartialTranscript)
              teardownSessionLocked()
              emitState("ended", sessionId)
            }
          } else {
            commitSegmentTextLocked(sessionId, lastPartialTranscript)
            teardownSessionLocked()
            emitState("ended", sessionId)
          }
        }
        promise.resolve(null)
      }
    }

    AsyncFunction("cancelListeningAsync") { targetSessionId: Int?, promise: Promise ->
      runOnMain {
        val sessionId = activeSessionId
        if (targetSessionId != null && targetSessionId > 0 && sessionId != targetSessionId) {
          promise.resolve(null)
          return@runOnMain
        }
        activeSessionId = sessionCounter.incrementAndGet()
        teardownSessionLocked()
        if (sessionId > 0) {
          emitState("ended", sessionId)
        }
        promise.resolve(null)
      }
    }

    OnActivityEntersForeground {
      runOnMain {
        isActivityInForeground = true
      }
    }

    OnActivityEntersBackground {
      runOnMain {
        isActivityInForeground = false
        if (sessionActive || recognizer != null) {
          val sessionId = activeSessionId
          activeSessionId = sessionCounter.incrementAndGet()
          teardownSessionLocked()
          emitState("ended", sessionId)
        }
      }
    }

    OnDestroy {
      runOnMain {
        isActivityInForeground = false
        activeSessionId = sessionCounter.incrementAndGet()
        teardownSessionLocked()
      }
    }
  }
}
