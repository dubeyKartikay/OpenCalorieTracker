package org.opencalorietracker.speech

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpeechSignalMapperTest {
  @Test
  fun normalizesRmsDbAcrossRangeAndClampsNonFinite() {
    assertEquals(0.0, SpeechSignalMapper.normalizeRmsDb(-5f), 0.0001)
    assertEquals(0.0, SpeechSignalMapper.normalizeRmsDb(-2f), 0.0001)
    assertEquals(0.5, SpeechSignalMapper.normalizeRmsDb(4f), 0.0001)
    assertEquals(1.0, SpeechSignalMapper.normalizeRmsDb(10f), 0.0001)
    assertEquals(1.0, SpeechSignalMapper.normalizeRmsDb(25f), 0.0001)
    assertEquals(0.0, SpeechSignalMapper.normalizeRmsDb(Float.NaN), 0.0001)
    assertEquals(0.0, SpeechSignalMapper.normalizeRmsDb(Float.POSITIVE_INFINITY), 0.0001)
  }

  @Test
  fun picksFirstCleanTranscript() {
    assertNull(SpeechSignalMapper.pickTranscript(null))
    assertNull(SpeechSignalMapper.pickTranscript(listOf("", "   ")))
    assertEquals("2 rotis and dal", SpeechSignalMapper.pickTranscript(listOf("  ", " 2   rotis  and\tdal ")))
  }

  @Test
  fun mergesMultiSegmentTranscriptsCleanly() {
    assertEquals("two eggs", SpeechSignalMapper.mergeTranscript("", "  two   eggs "))
    assertEquals("two eggs and toast", SpeechSignalMapper.mergeTranscript("two eggs", "  and\ttoast "))
    assertEquals("two eggs", SpeechSignalMapper.mergeTranscript("two eggs", "   "))
    assertEquals("two eggs", SpeechSignalMapper.mergeTranscript("two eggs", null))
  }

  @Test
  fun mapsRecoverableAndPermissionErrors() {
    val noMatch = SpeechSignalMapper.mapError(SpeechSignalMapper.ERROR_NO_MATCH)
    assertTrue(noMatch.recoverable)
    assertTrue(noMatch.message.contains("try again", ignoreCase = true))

    val perm = SpeechSignalMapper.mapError(SpeechSignalMapper.ERROR_INSUFFICIENT_PERMISSIONS)
    assertFalse(perm.recoverable)
    assertTrue(perm.message.contains("permission", ignoreCase = true))
  }

  @Test
  fun neverAutoEndsOnNormalOrRepeatedSilencePausesAndOnlyResetsBudgetsOnDemonstratedRecovery() {
    val normalPause = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_SPEECH_TIMEOUT,
      segmentDurationMs = 4500L,
      readyDurationMs = 4200L,
      becameReadyInSegment = true,
      hadTranscriptInSegment = false,
      consecutiveRapidEmptyErrors = 2,
      consecutiveRecognizerErrors = 2,
      consecutiveNetworkErrors = 1,
      usingOnDevice = false,
      onDeviceAvailable = true,
      usingSegmentedMode = true,
    )
    assertTrue(normalPause.shouldRestart)
    assertEquals(0L, normalPause.delayMs)
    assertFalse(normalPause.recreateRecognizer)
    assertFalse(normalPause.disableSegmentedMode)
    assertEquals(0, normalPause.nextRapidEmptyErrors)
    // Sustained healthy listening (>= 2s) resets recognizer budget, while network budget stays intact without transcript.
    assertEquals(0, normalPause.nextRecognizerErrors)
    assertEquals(1, normalPause.nextNetworkErrors)

    val repeatedRapid = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_NO_MATCH,
      segmentDurationMs = 100L,
      readyDurationMs = 50L,
      becameReadyInSegment = true,
      hadTranscriptInSegment = false,
      consecutiveRapidEmptyErrors = 10,
      consecutiveRecognizerErrors = 3,
      consecutiveNetworkErrors = 2,
      usingOnDevice = false,
      onDeviceAvailable = false,
      usingSegmentedMode = false,
    )
    assertTrue(repeatedRapid.shouldRestart)
    assertTrue(repeatedRapid.recreateRecognizer)
    assertEquals(1_000L, repeatedRapid.delayMs)
    // Brief ready duration (< 2s) with no transcript does NOT reset either retry budget.
    assertEquals(3, repeatedRapid.nextRecognizerErrors)
    assertEquals(2, repeatedRapid.nextNetworkErrors)
  }

  @Test
  fun boundsRepeatedReadyThenImmediateFailureAndKeepsNetworkBudgetIndependent() {
    // Becoming ready and immediately failing ERROR_CLIENT does NOT reset the recognizer budget.
    val readyThenImmediateClient = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_CLIENT,
      segmentDurationMs = 150L,
      readyDurationMs = 100L,
      becameReadyInSegment = true,
      hadTranscriptInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveRecognizerErrors = SpeechSignalMapper.MAX_RECOGNIZER_ERRORS,
      consecutiveNetworkErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = false,
      usingSegmentedMode = false,
    )
    assertFalse(readyThenImmediateClient.shouldRestart)

    // 4 recognizer-busy retries do not consume the network retry budget.
    val firstNetworkAfterBusy = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_NETWORK,
      segmentDurationMs = 500L,
      readyDurationMs = 400L,
      becameReadyInSegment = true,
      hadTranscriptInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveRecognizerErrors = 4,
      consecutiveNetworkErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = false,
      usingSegmentedMode = false,
    )
    assertTrue(firstNetworkAfterBusy.shouldRestart)
    assertEquals(4, firstNetworkAfterBusy.nextRecognizerErrors)
    assertEquals(1, firstNetworkAfterBusy.nextNetworkErrors)
  }

  @Test
  fun fallsBackFromSegmentedModeWhenProviderFailsBeforeReady() {
    val fallback = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_CLIENT,
      segmentDurationMs = 50L,
      readyDurationMs = 0L,
      becameReadyInSegment = false,
      hadTranscriptInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveRecognizerErrors = 0,
      consecutiveNetworkErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = false,
      usingSegmentedMode = true,
    )
    assertTrue(fallback.shouldRestart)
    assertTrue(fallback.disableSegmentedMode)
    assertTrue(fallback.recreateRecognizer)
    assertEquals(0, fallback.nextRecognizerErrors)
  }

  @Test
  fun switchesToOnDeviceOnNetworkErrorAndCapsOfflineNetworkRetries() {
    val fallback = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_NETWORK,
      segmentDurationMs = 1500L,
      readyDurationMs = 1200L,
      becameReadyInSegment = true,
      hadTranscriptInSegment = true,
      consecutiveRapidEmptyErrors = 0,
      consecutiveRecognizerErrors = 0,
      consecutiveNetworkErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = true,
      usingSegmentedMode = false,
    )
    assertTrue(fallback.shouldRestart)
    assertTrue(fallback.recreateRecognizer)
    assertTrue(fallback.switchToOnDevice)
    assertEquals(0, fallback.nextNetworkErrors)

    val exhausted = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_NETWORK,
      segmentDurationMs = 500L,
      readyDurationMs = 300L,
      becameReadyInSegment = true,
      hadTranscriptInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveRecognizerErrors = 0,
      consecutiveNetworkErrors = SpeechSignalMapper.MAX_NETWORK_RETRIES,
      usingOnDevice = false,
      onDeviceAvailable = false,
      usingSegmentedMode = false,
    )
    assertFalse(exhausted.shouldRestart)
  }

  @Test
  fun neverRestartsOnFatalErrors() {
    val perm = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_INSUFFICIENT_PERMISSIONS,
      segmentDurationMs = 1000L,
      readyDurationMs = 0L,
      becameReadyInSegment = false,
      hadTranscriptInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveRecognizerErrors = 0,
      consecutiveNetworkErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = true,
      usingSegmentedMode = true,
    )
    assertFalse(perm.shouldRestart)

    val audio = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_AUDIO,
      segmentDurationMs = 1000L,
      readyDurationMs = 0L,
      becameReadyInSegment = false,
      hadTranscriptInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveRecognizerErrors = 0,
      consecutiveNetworkErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = true,
      usingSegmentedMode = true,
    )
    assertFalse(audio.shouldRestart)
  }
}
