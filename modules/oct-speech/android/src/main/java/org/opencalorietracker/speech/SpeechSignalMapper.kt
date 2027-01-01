package org.opencalorietracker.speech

/** Pure signal normalization, transcript merging, and continuous-session recovery policy for Android SpeechRecognizer. */
object SpeechSignalMapper {
  /** Android SpeechRecognizer error constants mirrored for JVM-only unit tests. */
  const val ERROR_NETWORK_TIMEOUT = 1
  const val ERROR_NETWORK = 2
  const val ERROR_AUDIO = 3
  const val ERROR_SERVER = 4
  const val ERROR_CLIENT = 5
  const val ERROR_SPEECH_TIMEOUT = 6
  const val ERROR_NO_MATCH = 7
  const val ERROR_RECOGNIZER_BUSY = 8
  const val ERROR_INSUFFICIENT_PERMISSIONS = 9
  const val ERROR_TOO_MANY_REQUESTS = 10
  const val ERROR_SERVER_DISCONNECTED = 11
  const val ERROR_LANGUAGE_NOT_SUPPORTED = 12
  const val ERROR_LANGUAGE_UNAVAILABLE = 13

  const val RAPID_EMPTY_ERROR_WINDOW_MS = 600L
  const val HEALTHY_READY_WINDOW_MS = 2_000L
  const val MAX_RECOGNIZER_ERRORS = 6
  const val MAX_NETWORK_RETRIES = 3

  /** Maps Android onRmsChanged dB values (typically -2..10 dB) into a clamped 0..1 bar level. */
  fun normalizeRmsDb(rmsDb: Float): Double {
    if (!rmsDb.isFinite()) return 0.0
    val clamped = ((rmsDb + 2.0f) / 12.0f).coerceIn(0f, 1f)
    return clamped.toDouble()
  }

  /** Selects the cleanest non-blank transcript candidate from recognizer results. */
  fun pickTranscript(candidates: List<String>?): String? {
    if (candidates == null) return null
    for (item in candidates) {
      val trimmed = item.trim().replace(Regex("\\s+"), " ")
      if (trimmed.isNotEmpty()) return trimmed
    }
    return null
  }

  /** Cleanly joins a new utterance segment onto previously committed text in the same session. */
  fun mergeTranscript(committed: String, addition: String?): String {
    val base = committed.trim().replace(Regex("\\s+"), " ")
    val next = addition?.trim()?.replace(Regex("\\s+"), " ").orEmpty()
    if (next.isEmpty()) return base
    if (base.isEmpty()) return next
    return "$base $next"
  }

  enum class ErrorAction {
    /** Silence / no-match boundary — never auto-end; restart seamlessly outside error budgets. */
    SILENCE_RESTART,
    /** Recognizer lifecycle failure — recreate recognizer with its own bounded retry budget. */
    RECOGNIZER_RESET,
    /** Network / remote service failure — switch to on-device if available or retry with its own budget. */
    NETWORK_RETRY,
    /** Permission, hardware, language, or quota error — stop and report immediately. */
    FATAL,
  }

  fun classifyError(code: Int): ErrorAction = when (code) {
    ERROR_NO_MATCH, ERROR_SPEECH_TIMEOUT -> ErrorAction.SILENCE_RESTART
    ERROR_RECOGNIZER_BUSY, ERROR_CLIENT, ERROR_SERVER_DISCONNECTED -> ErrorAction.RECOGNIZER_RESET
    ERROR_NETWORK_TIMEOUT, ERROR_NETWORK, ERROR_SERVER -> ErrorAction.NETWORK_RETRY
    else -> ErrorAction.FATAL
  }

  data class RecoveryDecision(
    val shouldRestart: Boolean,
    val delayMs: Long,
    val recreateRecognizer: Boolean,
    val switchToOnDevice: Boolean,
    val disableSegmentedMode: Boolean,
    val nextRapidEmptyErrors: Int,
    val nextRecognizerErrors: Int,
    val nextNetworkErrors: Int,
  )

  /**
   * Keeps dictation alive across pauses until the user explicitly stops it, while maintaining
   * separate bounded budgets for recognizer failures and network failures that only reset on
   * demonstrated recovery (transcript received or sustained healthy ready listening).
   */
  fun decideErrorRecovery(
    code: Int,
    segmentDurationMs: Long,
    readyDurationMs: Long,
    becameReadyInSegment: Boolean,
    hadTranscriptInSegment: Boolean,
    consecutiveRapidEmptyErrors: Int,
    consecutiveRecognizerErrors: Int,
    consecutiveNetworkErrors: Int,
    usingOnDevice: Boolean,
    onDeviceAvailable: Boolean,
    usingSegmentedMode: Boolean,
  ): RecoveryDecision {
    val shouldFallbackFromSegmented = usingSegmentedMode && !becameReadyInSegment
    val demonstratedRecognizerRecovery =
      hadTranscriptInSegment || (becameReadyInSegment && readyDurationMs >= HEALTHY_READY_WINDOW_MS)
    return when (classifyError(code)) {
      ErrorAction.SILENCE_RESTART -> {
        val rapidEmpty = !hadTranscriptInSegment && segmentDurationMs < RAPID_EMPTY_ERROR_WINDOW_MS
        val nextRapid = if (rapidEmpty) consecutiveRapidEmptyErrors + 1 else 0
        val delay = when {
          !rapidEmpty -> 0L
          nextRapid == 1 -> 250L
          nextRapid == 2 -> 500L
          else -> 1_000L
        }
        RecoveryDecision(
          shouldRestart = true,
          delayMs = delay,
          recreateRecognizer = nextRapid >= 2 || shouldFallbackFromSegmented,
          switchToOnDevice = false,
          disableSegmentedMode = shouldFallbackFromSegmented,
          nextRapidEmptyErrors = nextRapid,
          nextRecognizerErrors = if (demonstratedRecognizerRecovery) 0 else consecutiveRecognizerErrors,
          nextNetworkErrors = if (hadTranscriptInSegment) 0 else consecutiveNetworkErrors,
        )
      }

      ErrorAction.RECOGNIZER_RESET -> {
        val baseRecognizerErrors = if (demonstratedRecognizerRecovery) 0 else consecutiveRecognizerErrors
        val nextRecognizer = if (shouldFallbackFromSegmented) baseRecognizerErrors else baseRecognizerErrors + 1
        if (nextRecognizer > MAX_RECOGNIZER_ERRORS) {
          RecoveryDecision(
            shouldRestart = false,
            delayMs = 0L,
            recreateRecognizer = false,
            switchToOnDevice = false,
            disableSegmentedMode = shouldFallbackFromSegmented,
            nextRapidEmptyErrors = consecutiveRapidEmptyErrors,
            nextRecognizerErrors = nextRecognizer,
            nextNetworkErrors = if (hadTranscriptInSegment) 0 else consecutiveNetworkErrors,
          )
        } else {
          val delay = when {
            shouldFallbackFromSegmented -> 150L
            nextRecognizer == 1 -> 250L
            nextRecognizer == 2 -> 500L
            else -> 1_000L
          }
          RecoveryDecision(
            shouldRestart = true,
            delayMs = delay,
            recreateRecognizer = true,
            switchToOnDevice = false,
            disableSegmentedMode = shouldFallbackFromSegmented,
            nextRapidEmptyErrors = consecutiveRapidEmptyErrors,
            nextRecognizerErrors = nextRecognizer,
            nextNetworkErrors = if (hadTranscriptInSegment) 0 else consecutiveNetworkErrors,
          )
        }
      }

      ErrorAction.NETWORK_RETRY -> {
        val switchOnDevice = !usingOnDevice && onDeviceAvailable
        if (switchOnDevice) {
          RecoveryDecision(
            shouldRestart = true,
            delayMs = 200L,
            recreateRecognizer = true,
            switchToOnDevice = true,
            disableSegmentedMode = shouldFallbackFromSegmented,
            nextRapidEmptyErrors = 0,
            nextRecognizerErrors = if (demonstratedRecognizerRecovery) 0 else consecutiveRecognizerErrors,
            nextNetworkErrors = 0,
          )
        } else {
          val baseNetworkErrors = if (hadTranscriptInSegment) 0 else consecutiveNetworkErrors
          val nextNetwork = baseNetworkErrors + 1
          if (nextNetwork > MAX_NETWORK_RETRIES) {
            RecoveryDecision(
              shouldRestart = false,
              delayMs = 0L,
              recreateRecognizer = false,
              switchToOnDevice = false,
              disableSegmentedMode = shouldFallbackFromSegmented,
              nextRapidEmptyErrors = consecutiveRapidEmptyErrors,
              nextRecognizerErrors = if (demonstratedRecognizerRecovery) 0 else consecutiveRecognizerErrors,
              nextNetworkErrors = nextNetwork,
            )
          } else {
            val delay = when (nextNetwork) {
              1 -> 300L
              2 -> 600L
              else -> 1_000L
            }
            RecoveryDecision(
              shouldRestart = true,
              delayMs = delay,
              recreateRecognizer = true,
              switchToOnDevice = false,
              disableSegmentedMode = shouldFallbackFromSegmented,
              nextRapidEmptyErrors = consecutiveRapidEmptyErrors,
              nextRecognizerErrors = if (demonstratedRecognizerRecovery) 0 else consecutiveRecognizerErrors,
              nextNetworkErrors = nextNetwork,
            )
          }
        }
      }

      ErrorAction.FATAL -> RecoveryDecision(
        shouldRestart = false,
        delayMs = 0L,
        recreateRecognizer = false,
        switchToOnDevice = false,
        disableSegmentedMode = false,
        nextRapidEmptyErrors = consecutiveRapidEmptyErrors,
        nextRecognizerErrors = consecutiveRecognizerErrors,
        nextNetworkErrors = consecutiveNetworkErrors,
      )
    }
  }

  data class MappedError(val message: String, val recoverable: Boolean)

  fun mapError(code: Int): MappedError = when (code) {
    ERROR_NO_MATCH, ERROR_SPEECH_TIMEOUT ->
      MappedError("Didn't catch that. Tap the mic to try again.", true)
    ERROR_INSUFFICIENT_PERMISSIONS ->
      MappedError("Microphone permission is required for voice dictation.", false)
    ERROR_AUDIO ->
      MappedError("Microphone is busy or unavailable.", false)
    ERROR_RECOGNIZER_BUSY ->
      MappedError("Speech recognizer is busy. Try again in a moment.", true)
    ERROR_NETWORK, ERROR_NETWORK_TIMEOUT, ERROR_SERVER, ERROR_SERVER_DISCONNECTED ->
      MappedError("Speech service could not be reached. Check connection or offline speech pack.", true)
    ERROR_LANGUAGE_NOT_SUPPORTED, ERROR_LANGUAGE_UNAVAILABLE ->
      MappedError("This language isn't available for speech recognition on this device.", false)
    ERROR_TOO_MANY_REQUESTS ->
      MappedError("Speech service rate limit reached. Try again shortly.", true)
    else ->
      MappedError("Voice dictation stopped unexpectedly.", true)
  }
}
