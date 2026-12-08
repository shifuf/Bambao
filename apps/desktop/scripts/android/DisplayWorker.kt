package __PACKAGE__

import android.content.Context
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContextWrapper
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import android.view.KeyEvent
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

/** Runs from this APK's dex under app_process as shell/root, with an independent Surface. */
object DisplayWorker {
    @Volatile private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var images: HandlerThread? = null
    private val frameLock = Any()
    private data class Frame(val capturedAt: Long, val sequence: Long, val bitmap: Bitmap)
    private data class Preview(val sequence: Long, val base64: String)
    private var latestFrame: Frame? = null
    private var latestPreview: Preview? = null
    private var paddedBuffer: ByteBuffer? = null
    private var sequence = 0L
    @Volatile private var frameNotBefore = 0L
    private var width = 0
    private var height = 0
    private val shell = DeviceShell()

    @JvmStatic fun main(args: Array<String>) {
        require(args.size == 3) { "Expected port, token and owner PID" }
        require(Build.VERSION.SDK_INT >= 30) { "Virtual display requires Android 11 or newer" }
        // app_process is outside the ordinary app sandbox. Permit the framework context bootstrap.
        val runtime = Class.forName("dalvik.system.VMRuntime")
        runtime.getDeclaredMethod("setHiddenApiExemptions", Array<String>::class.java)
            .invoke(runtime.getDeclaredMethod("getRuntime").invoke(null), arrayOf("L"))
        Looper.prepareMainLooper()
        val activityThread = Class.forName("android.app.ActivityThread")
        val thread = activityThread.getDeclaredMethod("systemMain").invoke(null)
        val system = activityThread.getDeclaredMethod("getSystemContext").invoke(thread) as Context
        val context = system.createPackageContext(if (android.os.Process.myUid() == 2000) "com.android.shell" else "android", 0)
        val service = DeviceHttp(args[1], args[0].toInt()) { path, body ->
            if (path == "/display/preview") preview(body) else route(context, path, body)
        }
        service.start()
        val parentPid = args[2].toInt()
        val handler = Handler(Looper.getMainLooper())
        val checkOwner = object : Runnable {
            override fun run() {
                try {
                    Os.kill(parentPid, 0)
                } catch (error: ErrnoException) {
                    if (error.errno == OsConstants.ESRCH) {
                        release()
                        kotlin.system.exitProcess(0)
                    }
                }
                handler.postDelayed(this, 3000)
            }
        }
        handler.post(checkOwner)
        Runtime.getRuntime().addShutdownHook(Thread { release() })
        Looper.loop()
    }

    @Synchronized private fun route(context: Context, path: String, body: JSONObject): JSONObject {
        return when (path) {
        "/status" -> state()
        "/display/create" -> create(context, body)
        "/display/frame" -> snapshot(displayId(body))
        "/display/launch" -> {
            val id = displayId(body)
            val packageName = body.getString("packageName")
            require(Regex("[a-zA-Z0-9_]+(\\.[a-zA-Z0-9_]+)+").matches(packageName)) { "Invalid package name" }
            val resolved = command(listOf("cmd", "package", "resolve-activity", "--brief", "--user", "0", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", packageName))
            val component = resolved.getString("stdout").lineSequence().lastOrNull { it.contains('/') && !it.contains(' ') }
                ?: throw IllegalArgumentException("This app has no launchable activity")
            // A background display does not become the system's top-resumed display. Do not wait
            // for that transition with -W; the next observation waits for a new display frame.
            frameNotBefore = SystemClock.elapsedRealtimeNanos()
            val result = command(listOf("am", "start", "--display", id.toString(), "--user", "0", "-f", "0x18000000", "-n", component))
            val combined = result.getString("stdout") + result.getString("stderr")
            require(result.getInt("exitCode") == 0 && !combined.contains("Error:", true) && !combined.contains("SecurityException")) { combined }
            result.put("displayId", id)
        }
        "/display/input" -> {
            val id = displayId(body)
            val args = mutableListOf("input", "-d", id.toString())
            fun coordinate(key: String, limit: Int): String {
                val value = body.getInt(key)
                require(value in 0 until limit) { "$key is outside the virtual display" }
                return value.toString()
            }
            when (body.getString("action")) {
                "tap" -> args.addAll(listOf("tap", coordinate("x", width), coordinate("y", height)))
                "swipe" -> args.addAll(listOf("swipe", coordinate("x", width), coordinate("y", height), coordinate("x2", width), coordinate("y2", height), body.optInt("durationMs", 300).coerceIn(1, 5000).toString()))
                "key" -> {
                    val code = body.getInt("keyCode")
                    require(code in 0..400) { "Invalid key code" }
                    args.addAll(listOf("keyevent", code.toString()))
                }
                "text" -> {
                    val text = body.getString("text")
                    require(text.length <= 4096) { "Text input is limited to 4096 characters" }
                    if (text.any { it.code !in 32..126 } || text.contains('%')) {
                        return paste(context, id, text)
                    }
                    args.addAll(listOf("text", text.replace(" ", "%s")))
                }
                else -> throw IllegalArgumentException("Unsupported virtual display input action")
            }
            val result = command(args)
            require(result.getInt("exitCode") == 0) { "Virtual display input failed (exit ${result.getInt("exitCode")}, timedOut=${result.optBoolean("timedOut")}): ${result.getString("stderr")}" }
            result.put("displayId", id)
        }
        "/display/stop" -> {
            release()
            Handler(Looper.getMainLooper()).postDelayed({ kotlin.system.exitProcess(0) }, 250)
            JSONObject().put("stopped", true)
        }
        else -> throw IllegalArgumentException("Unknown display endpoint")
        }
    }

    private fun command(args: List<String>): JSONObject = shell.execute(listOf("/system/bin/sh", "-c", args.joinToString(" ") { DeviceShell.quote(it) }), 15_000)

    /** Android's input text cannot encode Unicode. Paste through the focused virtual-display editor. */
    private fun paste(context: Context, id: Int, text: String): JSONObject {
        val identity = object : ContextWrapper(context) {
            override fun getPackageName(): String = if (android.os.Process.myUid() == 2000) "com.android.shell" else "android"
            override fun getOpPackageName(): String = packageName
        }
        // The system Context keeps opPackageName=android even after createPackageContext.
        // Construct this manager with the actual shell identity used for AppOps attribution.
        val clipboard = ClipboardManager::class.java.getDeclaredConstructor(Context::class.java, Handler::class.java)
            .newInstance(identity, Handler(Looper.getMainLooper()))
        val previous = clipboard.primaryClip
        val content = ClipData.newPlainText("Bambao virtual display input", text)
        clipboard.setPrimaryClip(content)
        try {
            val keys = if (Build.VERSION.SDK_INT >= 33) {
                listOf("keycombination", KeyEvent.KEYCODE_CTRL_LEFT.toString(), KeyEvent.KEYCODE_V.toString())
            } else {
                listOf("keyevent", KeyEvent.KEYCODE_PASTE.toString())
            }
            val result = command(listOf("input", "-d", id.toString()) + keys)
            check(result.getInt("exitCode") == 0 && result.getString("stderr").isBlank()) {
                "Android rejected keyboard input on the virtual display: ${result.getString("stderr")}"
            }
            Thread.sleep(250)
        } finally {
            val current = clipboard.primaryClip
            if (current?.description?.label == "Bambao virtual display input" && current.getItemAt(0).text?.toString() == text) {
                if (previous == null) clipboard.clearPrimaryClip() else clipboard.setPrimaryClip(previous)
            }
        }
        return JSONObject().put("displayId", id).put("stdout", "").put("stderr", "").put("exitCode", 0)
    }

    private fun displayId(body: JSONObject = JSONObject()): Int {
        val id = display?.display?.displayId ?: throw IllegalStateException("Create a virtual display first")
        check(id > 0 && display?.display?.isValid == true) { "Virtual display disconnected" }
        check(!body.has("expectedDisplayId") || body.getInt("expectedDisplayId") == id) { "Virtual display changed" }
        return id
    }

    private fun state(): JSONObject = JSONObject().put("active", display?.display?.isValid == true)
        .put("displayId", display?.display?.displayId ?: JSONObject.NULL).put("width", width).put("height", height)

    private fun snapshot(id: Int): JSONObject {
        val deadline = SystemClock.elapsedRealtime() + 2000
        do {
            synchronized(frameLock) {
                val frame = latestFrame?.takeIf { it.capturedAt >= frameNotBefore }
                if (frame != null) {
                    val data = encode(frame.bitmap, width, height, Bitmap.CompressFormat.PNG, 100)
                    return JSONObject().put("base64", data).put("mime", "image/png")
                        .put("width", width).put("height", height).put("displayId", id)
                }
            }
            SystemClock.sleep(40)
        } while (SystemClock.elapsedRealtime() < deadline)
        throw IllegalStateException("Virtual display has not produced a new frame yet. Request another frame after the screen updates.")
    }

    private fun preview(body: JSONObject): JSONObject = synchronized(frameLock) {
        val current = display?.display
        if (current == null || !current.isValid || current.displayId != body.optInt("expectedDisplayId")) {
            return@synchronized JSONObject().put("active", false)
        }
        val result = JSONObject().put("active", true).put("displayId", current.displayId).put("width", width).put("height", height)
        val frame = latestFrame
        if (frame != null && frame.sequence > body.optLong("after")) {
            val preview = latestPreview?.takeIf { it.sequence == frame.sequence } ?: run {
                val scale = minOf(1f, 800f / maxOf(width, height))
                val data = encode(frame.bitmap, (width * scale).toInt(), (height * scale).toInt(), Bitmap.CompressFormat.JPEG, 76)
                Preview(frame.sequence, data).also { latestPreview = it }
            }
            result.put("sequence", preview.sequence).put("base64", preview.base64)
        }
        result
    }

    /** Generate the full PNG on observation and a scaled JPEG only when a live viewer needs a new frame. */
    private fun encode(bitmap: Bitmap, targetWidth: Int, targetHeight: Int, format: Bitmap.CompressFormat, quality: Int): String {
        val original = targetWidth == bitmap.width && targetHeight == bitmap.height && targetWidth == width
        val output = if (original) bitmap else Bitmap.createBitmap(targetWidth, targetHeight, Bitmap.Config.ARGB_8888)
        try {
            if (!original) {
                Canvas(output).drawBitmap(bitmap, Rect(0, 0, width, height), Rect(0, 0, targetWidth, targetHeight), Paint(Paint.FILTER_BITMAP_FLAG))
            }
            val bytes = ByteArrayOutputStream()
            check(output.compress(format, quality, bytes)) { "Could not encode a virtual display frame" }
            return Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
        } finally {
            if (!original) output.recycle()
        }
    }

    private fun cacheFrame(source: ImageReader, image: Image, capturedAt: Long) = synchronized(frameLock) {
        if (source !== reader) return@synchronized
        val plane = image.planes[0]
        val paddedWidth = plane.rowStride / plane.pixelStride
        val requiredBytes = plane.rowStride * image.height
        val pixels = plane.buffer.apply { rewind() }
        val buffer = if (pixels.remaining() >= requiredBytes) pixels else {
            // Some grallocs omit the padding after the last visible row.
            check(pixels.remaining() >= requiredBytes - plane.rowStride + image.width * plane.pixelStride) { "Incomplete display frame" }
            val padded = paddedBuffer?.takeIf { it.capacity() >= requiredBytes }
                ?: ByteBuffer.allocateDirect(requiredBytes).also { paddedBuffer = it }
            padded.clear()
            padded.put(pixels)
            padded.rewind()
            padded
        }
        val previous = latestFrame?.bitmap
        val bitmap = previous ?: Bitmap.createBitmap(paddedWidth, image.height, Bitmap.Config.ARGB_8888)
        try {
            bitmap.copyPixelsFromBuffer(buffer)
            latestFrame = Frame(capturedAt, ++sequence, bitmap)
        } catch (error: Exception) {
            if (previous == null) bitmap.recycle()
            throw error
        }
    }

    private fun create(context: Context, body: JSONObject): JSONObject {
        release()
        require(Build.VERSION.SDK_INT >= 34) { "This device cannot guarantee independent display focus. Phone app operation requires Android 14 or newer; main-screen operation is disabled." }
        width = body.optInt("width", 720)
        height = body.optInt("height", 1280)
        val density = body.optInt("density", 240)
        require(width in 240..2160 && height in 240..3840 && width.toLong() * height <= 8_294_400 && density in 72..640) { "Invalid display dimensions or density" }
        val thread = HandlerThread("bambao-display-images").apply { start() }
        images = thread
        val output = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3)
        synchronized(frameLock) { reader = output }
        var lastFrame = 0L
        var lastCapturedAt = 0L
        output.setOnImageAvailableListener({ source ->
            val capturedAt = SystemClock.elapsedRealtimeNanos()
            val image = try { source.acquireLatestImage() } catch (_: Exception) { null }
            if (image != null) {
                try {
                    val now = SystemClock.elapsedRealtime()
                    if (now - lastFrame >= 90 || lastCapturedAt < frameNotBefore) {
                        cacheFrame(source, image, capturedAt)
                        lastFrame = now
                        lastCapturedAt = capturedAt
                    }
                } catch (error: Exception) {
                    android.util.Log.w("BambaoDisplay", "Frame capture failed", error)
                } finally { image.close() }
            }
        }, Handler(thread.looper))
        try {
            val manager = context.getSystemService(DisplayManager::class.java)
            // OWN_CONTENT_ONLY prevents mirroring. DESTROY_CONTENT_ON_REMOVAL keeps activities
            // from moving to the phone's main display when this display closes.
            // OWN_FOCUS | STEAL_TOP_FOCUS_DISABLED require TRUSTED on Android 14+.
            val flags = 1 or 2 or 8 or 64 or 256 or 1024 or (1 shl 14) or (1 shl 16)
            display = manager.createVirtualDisplay("Bambao independent screen", width, height, density, output.surface, flags)
                ?: throw IllegalStateException("The Android display service refused a virtual display")
            val id = displayId()
            val required = (1 shl 7) or (1 shl 11) or (1 shl 12)
            check(display!!.display.flags and required == required) { "Android did not grant isolated display focus. Main-screen operation is disabled." }
            val global = Class.forName("android.view.WindowManagerGlobal")
            val window = global.getDeclaredMethod("getWindowManagerService").invoke(null)
            window.javaClass.getMethod("setDisplayImePolicy", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType).invoke(window, id, 2)
            check(window.javaClass.getMethod("getDisplayImePolicy", Int::class.javaPrimitiveType).invoke(window, id) == 2) { "Cannot isolate the virtual display keyboard from the main screen" }
            return state()
        } catch (error: Throwable) {
            release()
            throw error
        }
    }

    @Synchronized private fun release() {
        display?.release()
        display = null
        val previous = synchronized(frameLock) {
            val oldReader = reader
            reader = null
            latestFrame?.bitmap?.recycle()
            latestFrame = null
            latestPreview = null
            paddedBuffer = null
            oldReader
        }
        previous?.setOnImageAvailableListener(null, null)
        previous?.close()
        images?.quitSafely()
        images = null
        frameNotBefore = 0L
    }
}
