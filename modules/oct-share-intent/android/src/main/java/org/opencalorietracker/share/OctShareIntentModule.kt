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
  private var pendingResult: PendingShareResult? = null
  private var inFlightJob: Deferred<PendingShareResult?>? = null

  private sealed class PendingShareResult {
    abstract fun asMap(): Map<String, Any?>

    data class Image(
      val id: String,
      val uri: String,
      val imageDataUrl: String,
      val width: Int,
      val height: Int,
      val text: String?,
    ) : PendingShareResult() {
      override fun asMap(): Map<String, Any?> = mapOf(
        "status" to "image",
        "id" to id,
        "uri" to uri,
        "imageDataUrl" to imageDataUrl,
        "width" to width,
        "height" to height,
        "text" to text,
      )
    }

    data class Failure(
      val id: String,
      val message: String,
    ) : PendingShareResult() {
      override fun asMap(): Map<String, Any?> = mapOf(
        "status" to "error",
        "id" to id,
        "message" to message,
      )
    }
  }

  private fun extractImageUri(intent: Intent): Uri? {
    return try {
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
      null
    } catch (_: Throwable) {
      null
    }
  }

  private fun isSafeExternalContentUri(context: Context, uri: Uri): Boolean {
    if (!ShareIntentHelper.isSupportedShareUri(uri.scheme, uri.authority, context.packageName)) {
      return false
    }
    val authority = uri.authority ?: return false
    return try {
      val providerInfo = context.packageManager.resolveContentProvider(authority, 0)
      providerInfo == null || providerInfo.packageName != context.packageName
    } catch (_: Throwable) {
      false
    }
  }

  private fun maybeIngestIntent(intent: Intent?) {
    if (intent == null) return
    val action = try { intent.action } catch (_: Throwable) { null } ?: return
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return

    val alreadyConsumed = try {
      intent.getBooleanExtra(CONSUMED_EXTRA, false)
    } catch (_: Throwable) {
      clearActivityIntentIfMatches(intent)
      return
    }
    if (alreadyConsumed) return

    val mimeType = try { intent.type } catch (_: Throwable) { null }
    if (!ShareIntentHelper.isImageMimeType(mimeType)) return

    val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext ?: return
    val uri = extractImageUri(intent)
    val sharedText = try {
      ShareIntentHelper.normalizeSharedText(intent.getStringExtra(Intent.EXTRA_TEXT))
    } catch (_: Throwable) {
      null
    }
    try {
      intent.putExtra(CONSUMED_EXTRA, true)
    } catch (_: Throwable) {
      // Ignore immutable/malformed extras and still clear activity intent below.
    }

    val shareId = "share_${System.currentTimeMillis()}_${shareCounter.incrementAndGet()}"
    if (uri == null || !isSafeExternalContentUri(context, uri)) {
      clearActivityIntentIfMatches(intent)
      val failure = PendingShareResult.Failure(shareId, "This shared photo could not be loaded.")
      synchronized(lock) {
        latestShareId = shareId
        inFlightJob?.cancel()
        inFlightJob = null
        pendingResult = failure
      }
      sendEvent("onSharedImageAvailable", mapOf("id" to shareId))
      return
    }

    synchronized(lock) {
      latestShareId = shareId
      inFlightJob?.cancel()
      pendingResult = null
      inFlightJob = scope.async {
        val result: PendingShareResult = try {
          decodeAndCacheSharedImage(context, shareId, uri, sharedText)
        } catch (_: Throwable) {
          PendingShareResult.Failure(shareId, "This shared photo could not be loaded.")
        }
        clearActivityIntentIfMatches(intent)
        val isCurrent = synchronized(lock) {
          if (latestShareId == shareId) {
            pendingResult = result
            inFlightJob = null
            true
          } else {
            false
          }
        }
        if (isCurrent) {
          sendEvent("onSharedImageAvailable", mapOf("id" to shareId))
          result
        } else {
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
  ): PendingShareResult.Image {
    val working: Bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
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
      val decoded = ShareIntentHelper.decodeLegacyTwoPass(
        openStream = { context.contentResolver.openInputStream(uri) },
        readBounds = { stream ->
          val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
          BitmapFactory.decodeStream(stream, null, bounds)
          Pair(bounds.outWidth, bounds.outHeight)
        },
        decodeBitmap = { stream, sampleSize ->
          val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
          BitmapFactory.decodeStream(stream, null, decodeOpts)
        },
        maxDimension = ShareIntentHelper.DEFAULT_MAX_DIMENSION,
      )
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
      return PendingShareResult.Image(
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

    Events("onSharedImageAvailable")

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
      scope.launch {
        try {
          while (true) {
            val active = synchronized(lock) { inFlightJob } ?: break
            if (active.isCompleted) break
            try {
              active.await()
            } catch (_: Throwable) {
              // Handled via buffered failure or superseded by a newer share.
            }
          }
          val result = synchronized(lock) {
            val current = pendingResult
            pendingResult = null
            current
          }
          promise.resolve(result?.asMap())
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
