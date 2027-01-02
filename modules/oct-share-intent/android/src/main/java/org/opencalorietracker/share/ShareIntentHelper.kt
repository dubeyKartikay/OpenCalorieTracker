package org.opencalorietracker.share

import kotlin.math.max
import kotlin.math.roundToInt

/** Pure JVM helpers for validating and scaling incoming shared meal photos. */
object ShareIntentHelper {
  const val DEFAULT_MAX_DIMENSION = 1600
  const val MAX_SHARED_TEXT_LENGTH = 500

  fun isImageMimeType(mimeType: String?): Boolean {
    if (mimeType.isNullOrBlank()) return true
    val normalized = mimeType.trim().lowercase()
    return normalized == "*/*" || normalized.startsWith("image/")
  }

  /**
   * Only accept externally readable content:// URIs and reject file:// or our own package's
   * providers so an exported Activity cannot be coerced into reading private app files.
   */
  fun isSupportedShareUri(scheme: String?, authority: String?, appPackageName: String?): Boolean {
    if (!scheme.equals("content", ignoreCase = true)) return false
    val cleanAuthority = authority?.trim()?.lowercase() ?: return false
    if (cleanAuthority.isEmpty()) return false
    val cleanPackage = appPackageName?.trim()?.lowercase()
    if (!cleanPackage.isNullOrEmpty()) {
      if (cleanAuthority == cleanPackage || cleanAuthority.startsWith("$cleanPackage.")) {
        return false
      }
    }
    return true
  }

  fun hasValidImageDimensions(width: Int, height: Int): Boolean = width > 0 && height > 0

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

  fun normalizeSharedText(text: String?): String? {
    val cleaned = text?.replace(Regex("\\s+"), " ")?.trim()
    if (cleaned.isNullOrEmpty()) return null
    return if (cleaned.length <= MAX_SHARED_TEXT_LENGTH) cleaned else cleaned.substring(0, MAX_SHARED_TEXT_LENGTH).trim()
  }
}
