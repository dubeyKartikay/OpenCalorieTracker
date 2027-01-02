package org.opencalorietracker.share

import kotlin.math.max
import kotlin.math.roundToInt

/** Pure JVM helpers for validating, orienting, and scaling incoming shared meal photos. */
object ShareIntentHelper {
  const val DEFAULT_MAX_DIMENSION = 1600

  data class ExifTransform(val rotationDegrees: Int, val flipHorizontal: Boolean)

  fun isImageMimeType(mimeType: String?): Boolean {
    if (mimeType.isNullOrBlank()) return true
    val normalized = mimeType.trim().lowercase()
    return normalized == "*/*" || normalized.startsWith("image/")
  }

  /**
   * Matches Android ContentResolver's user-qualified authority parsing (e.g. `0@authority`),
   * returning the bare provider authority if well-formed, or null if malformed/empty.
   */
  fun extractProviderAuthority(rawAuthority: String?): String? {
    val trimmed = rawAuthority?.trim() ?: return null
    if (trimmed.isEmpty() || trimmed.any { it.isWhitespace() }) return null
    val atIndex = trimmed.lastIndexOf('@')
    if (atIndex >= 0) {
      val userPrefix = trimmed.substring(0, atIndex)
      if (userPrefix.isEmpty() || !userPrefix.all { it.isDigit() }) return null
      val host = trimmed.substring(atIndex + 1)
      if (host.isEmpty() || host.contains('@')) return null
      return host.lowercase()
    }
    return trimmed.lowercase()
  }

  /**
   * Only accept externally readable content:// URIs whose resolved provider authority is
   * neither owned by our package nor prefixed by our package name.
   */
  fun isSupportedShareUri(
    scheme: String?,
    rawAuthority: String?,
    appPackageName: String?,
    ownProviderAuthorities: Collection<String> = emptyList(),
  ): Boolean {
    if (!scheme.equals("content", ignoreCase = true)) return false
    val providerAuthority = extractProviderAuthority(rawAuthority) ?: return false
    val cleanPackage = appPackageName?.trim()?.lowercase()
    if (!cleanPackage.isNullOrEmpty()) {
      if (providerAuthority == cleanPackage || providerAuthority.startsWith("$cleanPackage.")) {
        return false
      }
    }
    for (own in ownProviderAuthorities) {
      val cleanOwn = own.trim().lowercase()
      if (cleanOwn.isNotEmpty() && providerAuthority == cleanOwn) {
        return false
      }
    }
    return true
  }

  fun hasValidImageDimensions(width: Int, height: Int): Boolean = width > 0 && height > 0

  /** Maps android.media.ExifInterface orientation constants (1..8) to rotation & mirror transform. */
  fun exifOrientationToTransform(orientation: Int): ExifTransform = when (orientation) {
    2 -> ExifTransform(rotationDegrees = 0, flipHorizontal = true)    // ORIENTATION_FLIP_HORIZONTAL
    3 -> ExifTransform(rotationDegrees = 180, flipHorizontal = false) // ORIENTATION_ROTATE_180
    4 -> ExifTransform(rotationDegrees = 180, flipHorizontal = true)  // ORIENTATION_FLIP_VERTICAL
    5 -> ExifTransform(rotationDegrees = 270, flipHorizontal = true)  // ORIENTATION_TRANSPOSE
    6 -> ExifTransform(rotationDegrees = 90, flipHorizontal = false)  // ORIENTATION_ROTATE_90
    7 -> ExifTransform(rotationDegrees = 90, flipHorizontal = true)   // ORIENTATION_TRANSVERSE
    8 -> ExifTransform(rotationDegrees = 270, flipHorizontal = false) // ORIENTATION_ROTATE_270
    else -> ExifTransform(rotationDegrees = 0, flipHorizontal = false)
  }

  fun computeScaledSize(width: Int, height: Int, maxDimension: Int = DEFAULT_MAX_DIMENSION): Pair<Int, Int> {
    if (width <= 0 || height <= 0 || maxDimension <= 0) return Pair(0, 0)
    val longest = max(width, height)
    if (longest <= maxDimension) return Pair(width, height)
    val scale = maxDimension.toDouble() / longest.toDouble()
    val scaledWidth = max(1, (width * scale).roundToInt())
    val scaledHeight = max(1, (height * scale).roundToInt())
    return Pair(scaledWidth, scaledHeight)
  }

  fun computeInSampleSize(width: Int, height: Int, maxDimension: Int = DEFAULT_MAX_DIMENSION): Int {
    if (width <= 0 || height <= 0 || maxDimension <= 0) return 1
    var sampleSize = 1
    var halfWidth = width / 2
    var halfHeight = height / 2
    while (max(halfWidth / sampleSize, halfHeight / sampleSize) >= maxDimension) {
      sampleSize *= 2
    }
    return sampleSize
  }

  /**
   * Two-pass decode helper used on Android 8 / 8.1 (API 26-27), where the bounds-only pass
   * intentionally returns null after populating width/height.
   */
  fun <S : AutoCloseable, B> decodeLegacyTwoPass(
    openStream: () -> S?,
    readBounds: (S) -> Pair<Int, Int>,
    decodeBitmap: (S, Int) -> B?,
    maxDimension: Int = DEFAULT_MAX_DIMENSION,
  ): B {
    val boundsStream = openStream()
      ?: throw IllegalArgumentException("Unable to open shared image stream.")
    val (width, height) = boundsStream.use { stream -> readBounds(stream) }
    if (!hasValidImageDimensions(width, height)) {
      throw IllegalArgumentException("Unable to read shared image dimensions.")
    }
    val sampleSize = computeInSampleSize(width, height, maxDimension)
    val decodeStream = openStream()
      ?: throw IllegalArgumentException("Unable to reopen shared image stream.")
    return decodeStream.use { stream -> decodeBitmap(stream, sampleSize) }
      ?: throw IllegalArgumentException("Unable to decode shared image.")
  }
}
