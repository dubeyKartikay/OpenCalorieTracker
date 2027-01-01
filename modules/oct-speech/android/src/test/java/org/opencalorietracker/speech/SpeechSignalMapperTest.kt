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
  fun neverAutoEndsOnNormalOrRepeatedSilencePauses() {
    val normalPause = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_SPEECH_TIMEOUT,
      segmentDurationMs = 4500L,
      hadSpeechInSegment = false,
      consecutiveRapidEmptyErrors = 2,
      consecutiveTransientErrors = 1,
      usingOnDevice = false,
      onDeviceAvailable = true,
    )
    assertTrue(normalPause.shouldRestart)
    assertEquals(120L, normalPause.delayMs)
    assertFalse(normalPause.recreateRecognizer)
    assertEquals(0, normalPause.nextRapidEmptyErrors)
    assertEquals(0, normalPause.nextTransientErrors)

    // Even repeated rapid silence/no-match errors back off cleanly to 1s without auto-ending.
    val repeatedRapid = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_NO_MATCH,
      segmentDurationMs = 100L,
      hadSpeechInSegment = false,
      consecutiveRapidEmptyErrors = 10,
      consecutiveTransientErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = false,
    )
    assertTrue(repeatedRapid.shouldRestart)
    assertTrue(repeatedRapid.recreateRecognizer)
    assertEquals(1_000L, repeatedRapid.delayMs)
  }

  @Test
  fun keepsListeningAcrossRecognizerResetsWithCappedBackoff() {
    val busy = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_RECOGNIZER_BUSY,
      segmentDurationMs = 500L,
      hadSpeechInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveTransientErrors = 5,
      usingOnDevice = true,
      onDeviceAvailable = true,
    )
    assertTrue(busy.shouldRestart)
    assertTrue(busy.recreateRecognizer)
    assertEquals(1_000L, busy.delayMs)
  }

  @Test
  fun switchesToOnDeviceOnNetworkErrorAndCapsOfflineNetworkRetries() {
    val fallback = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_NETWORK,
      segmentDurationMs = 1500L,
      hadSpeechInSegment = true,
      consecutiveRapidEmptyErrors = 0,
      consecutiveTransientErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = true,
    )
    assertTrue(fallback.shouldRestart)
    assertTrue(fallback.recreateRecognizer)
    assertTrue(fallback.switchToOnDevice)
    assertEquals(0, fallback.nextTransientErrors)

    val exhausted = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_NETWORK,
      segmentDurationMs = 500L,
      hadSpeechInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveTransientErrors = SpeechSignalMapper.MAX_NETWORK_RETRIES,
      usingOnDevice = false,
      onDeviceAvailable = false,
    )
    assertFalse(exhausted.shouldRestart)
  }

  @Test
  fun neverRestartsOnFatalErrors() {
    val perm = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_INSUFFICIENT_PERMISSIONS,
      segmentDurationMs = 1000L,
      hadSpeechInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveTransientErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = true,
    )
    assertFalse(perm.shouldRestart)

    val audio = SpeechSignalMapper.decideErrorRecovery(
      code = SpeechSignalMapper.ERROR_AUDIO,
      segmentDurationMs = 1000L,
      hadSpeechInSegment = false,
      consecutiveRapidEmptyErrors = 0,
      consecutiveTransientErrors = 0,
      usingOnDevice = false,
      onDeviceAvailable = true,
    )
    assertFalse(audio.shouldRestart)
  }
}
