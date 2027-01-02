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
  fun extractsProviderAuthorityAndRejectsMalformedUserInfo() {
    assertEquals("com.google.android.apps.photos.contentprovider", ShareIntentHelper.extractProviderAuthority("com.google.android.apps.photos.contentprovider"))
    assertEquals("org.opencalorietracker.app.fileprovider", ShareIntentHelper.extractProviderAuthority("0@org.opencalorietracker.app.fileprovider"))
    assertEquals("media", ShareIntentHelper.extractProviderAuthority("10@MEDIA"))
    assertNull(ShareIntentHelper.extractProviderAuthority("user@media"))
    assertNull(ShareIntentHelper.extractProviderAuthority("@media"))
    assertNull(ShareIntentHelper.extractProviderAuthority("0@1@media"))
    assertNull(ShareIntentHelper.extractProviderAuthority(""))
    assertNull(ShareIntentHelper.extractProviderAuthority("  "))
  }

  @Test
  fun allowsOnlyExternalContentUrisAndRejectsFileOrSelfOrUserQualifiedSelfProviders() {
    val pkg = "org.opencalorietracker.app"
    val ownProviders = setOf("org.opencalorietracker.app.fileprovider", "custom.internal.provider")
    assertTrue(ShareIntentHelper.isSupportedShareUri("content", "com.google.android.apps.photos.contentprovider", pkg, ownProviders))
    assertTrue(ShareIntentHelper.isSupportedShareUri("content", "10@com.google.android.apps.photos.contentprovider", pkg, ownProviders))
    assertTrue(ShareIntentHelper.isSupportedShareUri("CONTENT", "media", pkg, ownProviders))

    assertFalse(ShareIntentHelper.isSupportedShareUri("file", "", pkg, ownProviders))
    assertFalse(ShareIntentHelper.isSupportedShareUri("file", null, pkg, ownProviders))
    assertFalse(ShareIntentHelper.isSupportedShareUri("https", "example.com", pkg, ownProviders))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", "", pkg, ownProviders))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", null, pkg, ownProviders))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", pkg, pkg, ownProviders))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", "$pkg.fileprovider", pkg, ownProviders))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", "0@$pkg.fileprovider", pkg, ownProviders))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", "0@custom.internal.provider", pkg, ownProviders))
    assertFalse(ShareIntentHelper.isSupportedShareUri("content", "ORG.OPENCALORIETRACKER.APP.provider", pkg, ownProviders))
  }

  @Test
  fun mapsAllExifOrientationsToRotationAndFlip() {
    assertEquals(ShareIntentHelper.ExifTransform(0, false), ShareIntentHelper.exifOrientationToTransform(1))
    assertEquals(ShareIntentHelper.ExifTransform(0, true), ShareIntentHelper.exifOrientationToTransform(2))
    assertEquals(ShareIntentHelper.ExifTransform(180, false), ShareIntentHelper.exifOrientationToTransform(3))
    assertEquals(ShareIntentHelper.ExifTransform(180, true), ShareIntentHelper.exifOrientationToTransform(4))
    assertEquals(ShareIntentHelper.ExifTransform(90, true), ShareIntentHelper.exifOrientationToTransform(5))
    assertEquals(ShareIntentHelper.ExifTransform(90, false), ShareIntentHelper.exifOrientationToTransform(6))
    assertEquals(ShareIntentHelper.ExifTransform(270, true), ShareIntentHelper.exifOrientationToTransform(7))
    assertEquals(ShareIntentHelper.ExifTransform(270, false), ShareIntentHelper.exifOrientationToTransform(8))
    assertEquals(ShareIntentHelper.ExifTransform(0, false), ShareIntentHelper.exifOrientationToTransform(0))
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
}
