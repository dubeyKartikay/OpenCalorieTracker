package org.opencalorietracker.share

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareIntentHelperTest {
  @Test
  fun acceptsImageAndWildcardMimeTypesAndRejectsNonImages() {
    assertTrue(ShareIntentHelper.isImageMimeType("image/jpeg"))
    assertTrue(ShareIntentHelper.isImageMimeType("IMAGE/PNG"))
    assertTrue(ShareIntentHelper.isImageMimeType("image/*"))
    assertTrue(ShareIntentHelper.isImageMimeType("*/*"))
    assertTrue(ShareIntentHelper.isImageMimeType(null))
    assertTrue(ShareIntentHelper.isImageMimeType("   "))
    assertFalse(ShareIntentHelper.isImageMimeType("text/plain"))
    assertFalse(ShareIntentHelper.isImageMimeType("video/mp4"))
    assertFalse(ShareIntentHelper.isImageMimeType("application/pdf"))
  }

  @Test
  fun allowsOnlyLocalContentAndFileSchemes() {
    assertTrue(ShareIntentHelper.isSupportedUriScheme("content"))
    assertTrue(ShareIntentHelper.isSupportedUriScheme("CONTENT"))
    assertTrue(ShareIntentHelper.isSupportedUriScheme("file"))
    assertFalse(ShareIntentHelper.isSupportedUriScheme("https"))
    assertFalse(ShareIntentHelper.isSupportedUriScheme("http"))
    assertFalse(ShareIntentHelper.isSupportedUriScheme(null))
  }

  @Test
  fun scalesLargeImagesWithoutUpscalingSmallOnes() {
    assertEquals(Pair(800, 600), ShareIntentHelper.computeScaledSize(800, 600, 1600))
    assertEquals(Pair(1600, 900), ShareIntentHelper.computeScaledSize(3200, 1800, 1600))
    assertEquals(Pair(738, 1600), ShareIntentHelper.computeScaledSize(1476, 3200, 1600))
    assertEquals(Pair(0, 0), ShareIntentHelper.computeScaledSize(0, 100, 1600))
  }

  @Test
  fun computesPowerOfTwoSampleSize() {
    assertEquals(1, ShareIntentHelper.computeInSampleSize(1200, 900, 1600))
    assertEquals(2, ShareIntentHelper.computeInSampleSize(4000, 3000, 1600))
    assertEquals(4, ShareIntentHelper.computeInSampleSize(8000, 6000, 1600))
  }

  @Test
  fun normalizesAndTruncatesSharedText() {
    assertNull(ShareIntentHelper.normalizeSharedText(null))
    assertNull(ShareIntentHelper.normalizeSharedText("   \n\t  "))
    assertEquals("Had this for breakfast", ShareIntentHelper.normalizeSharedText("  Had   this\nfor\tbreakfast  "))
    val longText = "a".repeat(ShareIntentHelper.MAX_SHARED_TEXT_LENGTH + 40)
    assertEquals(ShareIntentHelper.MAX_SHARED_TEXT_LENGTH, ShareIntentHelper.normalizeSharedText(longText)?.length)
  }
}
