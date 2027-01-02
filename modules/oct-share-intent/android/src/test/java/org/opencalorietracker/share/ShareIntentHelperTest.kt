package org.opencalorietracker.share

import java.io.ByteArrayInputStream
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
  fun allowsOnlyExternalContentUrisAndRejectsFileOrSelfProviders() {
    val pkg = "org.opencalorietracker.app"
    assertTrue(ShareIntentHelper.isSupportedShareUri("content", "com.google.android.apps.photos.contentprovider", pkg))
    assertTrue(ShareIntentHelper.isSupportedShareUri("CONTENT", "media", pkg))
    assertFalse(ShareIntentHelper.isSupportedShareUri("file", "", pkg))
    assertFalse(ShareIntentHelper.isSupportedShareUri("file", null, pkg))
    assertFalse(ShareIntentHelper.isSupportedShareUri("https", "example.com", pkg))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", "", pkg))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", null, pkg))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", pkg, pkg))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", "$pkg.fileprovider", pkg))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", "ORG.OPENCALORIETRACKER.APP.provider", pkg))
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
  fun legacyTwoPassDecodeHandlesBoundsPassReturningDimensionsAndRunsSecondPass() {
    var openCount = 0
    var receivedSampleSize = 0
    val decoded = ShareIntentHelper.decodeLegacyTwoPass(
      openStream = {
        openCount += 1
        ByteArrayInputStream(byteArrayOf(1, 2, 3))
      },
      readBounds = { _ -> Pair(4000, 3000) },
      decodeBitmap = { _, sampleSize ->
        receivedSampleSize = sampleSize
        "decoded-bitmap"
      },
      maxDimension = 1600,
    )
    assertEquals("decoded-bitmap", decoded)
    assertEquals(2, openCount)
    assertEquals(2, receivedSampleSize)
  }

  @Test(expected = IllegalArgumentException::class)
  fun legacyTwoPassDecodeRejectsInvalidImageBounds() {
    ShareIntentHelper.decodeLegacyTwoPass(
      openStream = { ByteArrayInputStream(byteArrayOf(1, 2, 3)) },
      readBounds = { _ -> Pair(-1, -1) },
      decodeBitmap = { _, _ -> "never-reached" },
    )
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
