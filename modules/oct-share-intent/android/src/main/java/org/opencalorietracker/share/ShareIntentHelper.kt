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

  fun isSupportedUriScheme(scheme: String?): Boolean {
    val normalized = scheme?.trim()?.lowercase() ?: return false
    return normalized == "content" || normalized == "file"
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

  fun normalizeSharedText(text: String?): String? {
    val cleaned = text?.replace(Regex("\\s+"), " ")?.trim()
    if (cleaned.isNullOrEmpty()) return null
    return if (cleaned.length <= MAX_SHARED_TEXT_LENGTH) cleaned else cleaned.substring(0, MAX_SHARED_TEXT_LENGTH).trim()
  }
}
