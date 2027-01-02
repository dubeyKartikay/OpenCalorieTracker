package org.opencalorietracker.share

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.graphics.Matrix
import android.media.ExifInterface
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
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class OctShareIntentModule : Module() {
  private val lock = Any()
  private val mainHandler = Handler(Looper.getMainLooper())
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val shareCounter = AtomicLong(0)
  private var latestShareId: String? = null
  private var pendingResult: PendingShareResult? = null
  private var inFlightJob: Job? = null
  private var currentWaiter: CompletableDeferred<PendingShareResult?>? = null
  private val queueReceiver: (Intent) -> Unit = { intent -> maybeIngestIntent(intent) }

  private sealed class PendingShareResult {
    abstract fun asMap(): Map<String, Any?>

    data class Image(
      val id: String,
      val uri: String,
      val imageDataUrl: String,
      val width: Int,
      val height: Int,
    ) : PendingShareResult() {
      override fun asMap(): Map<String, Any?> = mapOf(
        "status" to "image",
        "id" to id,
        "uri" to uri,
        "imageDataUrl" to imageDataUrl,
        "width" to width,
        "height" to height,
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

  private fun getOwnProviderAuthorities(context: Context): Set<String> {
    return try {
      val packageInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.packageManager.getPackageInfo(
          context.packageName,
          PackageManager.PackageInfoFlags.of(PackageManager.GET_PROVIDERS.toLong()),
        )
      } else {
        @Suppress("DEPRECATION")
        context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PROVIDERS)
      }
      val result = mutableSetOf<String>()
      packageInfo.providers?.forEach { provider ->
        provider.authority?.split(';')?.forEach { part ->
          val clean = part.trim().lowercase()
          if (clean.isNotEmpty()) result.add(clean)
        }
      }
      result
    } catch (_: Throwable) {
      emptySet()
    }
  }

  private fun isSafeExternalContentUri(context: Context, uri: Uri): Boolean {
    val ownAuthorities = getOwnProviderAuthorities(context)
    if (!ShareIntentHelper.isSupportedShareUri(uri.scheme, uri.authority, context.packageName, ownAuthorities)) {
      return false
    }
    val providerAuthority = ShareIntentHelper.extractProviderAuthority(uri.authority) ?: return false
    return try {
      val providerInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.packageManager.resolveContentProvider(providerAuthority, PackageManager.ComponentInfoFlags.of(0L))
      } else {
        @Suppress("DEPRECATION")
        context.packageManager.resolveContentProvider(providerAuthority, 0)
      }
      // On Android 11+ (package visibility), resolveContentProvider may return null for external
      // apps not declared in <queries>, whereas our own package's providers are always visible and
      // already excluded above via getOwnProviderAuthorities + packageName prefix checks.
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
    try {
      intent.putExtra(CONSUMED_EXTRA, true)
    } catch (_: Throwable) {
      // Ignore immutable/malformed extras and still clear activity intent below.
    }

    val shareId = "share_${System.currentTimeMillis()}_${shareCounter.incrementAndGet()}"
    if (uri == null || !isSafeExternalContentUri(context, uri)) {
      clearActivityIntentIfMatches(intent)
      val failure = PendingShareResult.Failure(shareId, "This shared photo could not be loaded.")
      val previousWaiter: CompletableDeferred<PendingShareResult?>?
      synchronized(lock) {
        latestShareId = shareId
        inFlightJob?.cancel()
        inFlightJob = null
        previousWaiter = currentWaiter
        currentWaiter = null
        pendingResult = failure
      }
      previousWaiter?.complete(null)
      sendEvent("onSharedImageAvailable", mapOf("id" to shareId))
      return
    }

    val nextWaiter = CompletableDeferred<PendingShareResult?>()
    val previousWaiter: CompletableDeferred<PendingShareResult?>?
    synchronized(lock) {
      latestShareId = shareId
      inFlightJob?.cancel()
      previousWaiter = currentWaiter
      currentWaiter = nextWaiter
      pendingResult = null
      inFlightJob = scope.launch {
        val result: PendingShareResult = try {
          decodeAndCacheSharedImage(context, shareId, uri)
        } catch (_: Throwable) {
          PendingShareResult.Failure(shareId, "This shared photo could not be loaded.")
        }
        clearActivityIntentIfMatches(intent)
        val isCurrent = synchronized(lock) {
          if (latestShareId == shareId) {
            pendingResult = result
            if (currentWaiter === nextWaiter) currentWaiter = null
            inFlightJob = null
            true
          } else {
            false
          }
        }
        nextWaiter.complete(if (isCurrent) result else null)
        if (isCurrent) {
          sendEvent("onSharedImageAvailable", mapOf("id" to shareId))
        }
      }
    }
    // Wake any consumer awaiting a superseded (possibly stalled) share immediately.
    previousWaiter?.complete(null)
  }

  private fun clearActivityIntentIfMatches(handledIntent: Intent) {
    mainHandler.post {
      val activity = appContext.currentActivity ?: return@post
      if (activity.intent === handledIntent) {
        activity.intent = Intent(Intent.ACTION_MAIN)
      }
    }
  }

  private fun readLegacyExifOrientation(context: Context, uri: Uri): Int {
    return try {
      context.contentResolver.openInputStream(uri)?.use { stream ->
        ExifInterface(stream).getAttributeInt(
          ExifInterface.TAG_ORIENTATION,
          ExifInterface.ORIENTATION_NORMAL,
        )
      } ?: ExifInterface.ORIENTATION_NORMAL
    } catch (_: Throwable) {
      ExifInterface.ORIENTATION_NORMAL
    }
  }

  private fun applyExifTransform(bitmap: Bitmap, orientation: Int): Bitmap {
    val transform = ShareIntentHelper.exifOrientationToTransform(orientation)
    if (transform.rotationDegrees == 0 && !transform.flipHorizontal) return bitmap
    val matrix = Matrix()
    if (transform.flipHorizontal) {
      matrix.postScale(-1f, 1f)
    }
    if (transform.rotationDegrees != 0) {
      matrix.postRotate(transform.rotationDegrees.toFloat())
    }
    val transformed = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    if (transformed != bitmap) {
      bitmap.recycle()
    }
    return transformed
  }

  private fun decodeAndCacheSharedImage(
    context: Context,
    shareId: String,
    uri: Uri,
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
      val orientation = readLegacyExifOrientation(context, uri)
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
      val oriented = applyExifTransform(decoded, orientation)
      val (targetW, targetH) = ShareIntentHelper.computeScaledSize(
        oriented.width,
        oriented.height,
        ShareIntentHelper.DEFAULT_MAX_DIMENSION,
      )
      if (targetW > 0 && targetH > 0 && (targetW != oriented.width || targetH != oriented.height)) {
        val scaled = Bitmap.createScaledBitmap(oriented, targetW, targetH, true)
        if (scaled != oriented) oriented.recycle()
        scaled
      } else {
        oriented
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
      val stashed = ShareIntentQueue.attach(queueReceiver)
      if (stashed != null) {
        maybeIngestIntent(stashed)
      } else {
        maybeIngestIntent(appContext.currentActivity?.intent)
      }
    }

    OnActivityEntersForeground {
      val stashed = ShareIntentQueue.takeStashed()
      if (stashed != null) {
        maybeIngestIntent(stashed)
      } else {
        maybeIngestIntent(appContext.currentActivity?.intent)
      }
    }

    OnNewIntent { intent: Intent ->
      maybeIngestIntent(intent)
    }

    AsyncFunction("consumePendingSharedImageAsync") { promise: Promise ->
      val stashed = ShareIntentQueue.takeStashed()
      if (stashed != null) {
        maybeIngestIntent(stashed)
      } else {
        maybeIngestIntent(appContext.currentActivity?.intent)
      }
      scope.launch {
        try {
          while (true) {
            val waiter = synchronized(lock) { currentWaiter } ?: break
            try {
              waiter.await()
            } catch (_: Throwable) {
              // Superseded or cancelled; loop checks the latest waiter/result.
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
      ShareIntentQueue.detach(queueReceiver)
      val waiter = synchronized(lock) {
        val current = currentWaiter
        currentWaiter = null
        current
      }
      waiter?.complete(null)
      scope.cancel()
    }
  }

  companion object {
    private const val CONSUMED_EXTRA = "org.opencalorietracker.share.CONSUMED"
  }
}
