package org.opencalorietracker.share

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class OctShareIntentModule : Module() {
  private val lock = Any()
  private val mainHandler = Handler(Looper.getMainLooper())
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val shareCounter = AtomicLong(0)
  private var latestShareId: String? = null
  private var pendingPayload: SharedPayload? = null
  private var inFlightJob: Deferred<SharedPayload?>? = null

  private data class SharedPayload(
    val id: String,
    val uri: String,
    val imageDataUrl: String,
    val width: Int,
    val height: Int,
    val text: String?,
  ) {
    fun asMap(): Map<String, Any?> = mapOf(
      "id" to id,
      "uri" to uri,
      "imageDataUrl" to imageDataUrl,
      "width" to width,
      "height" to height,
      "text" to text,
    )
  }

  private fun extractImageUri(intent: Intent): Uri? {
    val action = intent.action ?: return null
    if (action == Intent.ACTION_SEND) {
      val stream = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        @Suppress("DEPRECATION")
        intent.getParcelableExtra(Intent.EXTRA_STREAM)
      }
      if (stream != null) return stream
    } else if (action == Intent.ACTION_SEND_MULTIPLE) {
      val streams = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        @Suppress("DEPRECATION")
        intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
      }
      val first = streams?.firstOrNull()
      if (first != null) return first
    } else {
      return null
    }
    val clipData = intent.clipData
    if (clipData != null && clipData.itemCount > 0) {
      for (index in 0 until clipData.itemCount) {
        val uri = clipData.getItemAt(index)?.uri
        if (uri != null) return uri
      }
    }
    return null
  }

  private fun maybeIngestIntent(intent: Intent?) {
    if (intent == null) return
    val action = intent.action ?: return
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return
    if (intent.getBooleanExtra(CONSUMED_EXTRA, false)) return
    if (!ShareIntentHelper.isImageMimeType(intent.type)) return

    val uri = extractImageUri(intent) ?: return
    if (!ShareIntentHelper.isSupportedUriScheme(uri.scheme)) return

    val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext ?: return
    val sharedText = ShareIntentHelper.normalizeSharedText(intent.getStringExtra(Intent.EXTRA_TEXT))
    intent.putExtra(CONSUMED_EXTRA, true)

    val shareId = "share_${System.currentTimeMillis()}_${shareCounter.incrementAndGet()}"
    synchronized(lock) {
      latestShareId = shareId
      inFlightJob?.cancel()
      pendingPayload = null
      inFlightJob = scope.async {
        try {
          val payload = decodeAndCacheSharedImage(context, shareId, uri, sharedText)
          val isCurrent = synchronized(lock) {
            if (latestShareId == shareId) {
              pendingPayload = payload
              true
            } else {
              false
            }
          }
          clearActivityIntentIfMatches(intent)
          if (isCurrent) {
            sendEvent("onSharedImageAvailable", mapOf("id" to payload.id))
            payload
          } else {
            null
          }
        } catch (_: Throwable) {
          clearActivityIntentIfMatches(intent)
          val isCurrent = synchronized(lock) { latestShareId == shareId }
          if (isCurrent) {
            sendEvent("onSharedImageError", mapOf("message" to "This shared photo could not be loaded."))
          }
          null
        }
      }
    }
  }

  private fun clearActivityIntentIfMatches(handledIntent: Intent) {
    mainHandler.post {
      val activity = appContext.currentActivity ?: return@post
      if (activity.intent === handledIntent) {
        activity.intent = Intent(Intent.ACTION_MAIN)
      }
    }
  }

  private fun decodeAndCacheSharedImage(
    context: Context,
    shareId: String,
    uri: Uri,
    sharedText: String?,
  ): SharedPayload {
    var working: Bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val source = ImageDecoder.createSource(context.contentResolver, uri)
      ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        val (targetW, targetH) = ShareIntentHelper.computeScaledSize(
          info.size.width,
          info.size.height,
          ShareIntentHelper.DEFAULT_MAX_DIMENSION,
        )
        if (targetW > 0 && targetH > 0) {
          decoder.setTargetSize(targetW, targetH)
        }
      }
    } else {
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      context.contentResolver.openInputStream(uri)?.use { stream ->
        BitmapFactory.decodeStream(stream, null, bounds)
      } ?: throw IllegalArgumentException("Unable to open shared image stream.")
      val decodeOpts = BitmapFactory.Options().apply {
        inSampleSize = ShareIntentHelper.computeInSampleSize(
          bounds.outWidth,
          bounds.outHeight,
          ShareIntentHelper.DEFAULT_MAX_DIMENSION,
        )
      }
      val decoded = context.contentResolver.openInputStream(uri)?.use { stream ->
        BitmapFactory.decodeStream(stream, null, decodeOpts)
      } ?: throw IllegalArgumentException("Unable to decode shared image.")
      val (targetW, targetH) = ShareIntentHelper.computeScaledSize(
        decoded.width,
        decoded.height,
        ShareIntentHelper.DEFAULT_MAX_DIMENSION,
      )
      if (targetW > 0 && targetH > 0 && (targetW != decoded.width || targetH != decoded.height)) {
        val scaled = Bitmap.createScaledBitmap(decoded, targetW, targetH, true)
        if (scaled != decoded) decoded.recycle()
        scaled
      } else {
        decoded
      }
    }

    try {
      val outStream = ByteArrayOutputStream()
      if (!working.compress(Bitmap.CompressFormat.JPEG, 82, outStream)) {
        throw IllegalStateException("Could not encode shared photo.")
      }
      val jpegBytes = outStream.toByteArray()
      pruneOldSharedFiles(context.cacheDir)
      val file = File(context.cacheDir, "oct_shared_${System.currentTimeMillis()}.jpg")
      file.writeBytes(jpegBytes)
      val base64 = Base64.encodeToString(jpegBytes, Base64.NO_WRAP)
      return SharedPayload(
        id = shareId,
        uri = Uri.fromFile(file).toString(),
        imageDataUrl = "data:image/jpeg;base64,$base64",
        width = working.width,
        height = working.height,
        text = sharedText,
      )
    } finally {
      if (!working.isRecycled) working.recycle()
    }
  }

  private fun pruneOldSharedFiles(cacheDir: File) {
    try {
      val files = cacheDir.listFiles { _, name ->
        name.startsWith("oct_shared_") && name.endsWith(".jpg")
      } ?: return
      if (files.size <= 5) return
      files.sortByDescending { it.lastModified() }
      for (index in 5 until files.size) {
        files[index].delete()
      }
    } catch (_: Throwable) {
      // Cache pruning is best-effort.
    }
  }

  override fun definition() = ModuleDefinition {
    Name("OctShareIntent")

    Events("onSharedImageAvailable", "onSharedImageError")

    Function("isAvailable") { true }

    OnCreate {
      maybeIngestIntent(appContext.currentActivity?.intent)
    }

    OnActivityEntersForeground {
      maybeIngestIntent(appContext.currentActivity?.intent)
    }

    OnNewIntent { intent: Intent ->
      maybeIngestIntent(intent)
    }

    AsyncFunction("consumePendingSharedImageAsync") { promise: Promise ->
      maybeIngestIntent(appContext.currentActivity?.intent)
      val active = synchronized(lock) { inFlightJob }
      scope.launch {
        try {
          if (active != null) {
            try {
              active.await()
            } catch (_: Throwable) {
              // Handled via event or superseded by a newer share.
            }
          }
          val payload = synchronized(lock) {
            val current = pendingPayload
            pendingPayload = null
            current
          }
          promise.resolve(payload?.asMap())
        } catch (error: Throwable) {
          promise.reject("E_SHARE_CONSUME", error.message ?: "Could not consume shared photo.", error)
        }
      }
    }

    OnDestroy {
      scope.cancel()
    }
  }

  companion object {
    private const val CONSUMED_EXTRA = "org.opencalorietracker.share.CONSUMED"
  }
}
