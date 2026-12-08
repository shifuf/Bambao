package __PACKAGE__

import android.content.Context
import android.content.pm.ApplicationInfo
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

class DeviceHost private constructor(private val context: Context) {
    private val shell = DeviceShell()
    private val token = randomToken()
    private val service = DeviceHttp(token) { path, body -> route(path, body) }
    private data class DisplayProcess(val process: Process, val port: Int, val token: String)
    @Volatile private var displayWorker: DisplayProcess? = null
    private val displayLog = StringBuilder()
    private val libraries = context.applicationInfo.nativeLibraryDir
    private val adb = File(libraries, "libexec_adb.so")
    private val adbLock = Any()
    private var adbServer: Process? = null
    private val environment: Map<String, String> get() = mapOf(
        "HOME" to context.filesDir.absolutePath,
        "TMPDIR" to context.cacheDir.absolutePath,
        "LD_LIBRARY_PATH" to "${File(context.dataDir, "server/lib").absolutePath}:$libraries",
        "PATH" to "$libraries:/system/bin:/system/xbin",
        "ADB_SERVER_PORT" to ADB_PORT.toString(),
        "ANDROID_ADB_SERVER_PORT" to ADB_PORT.toString(),
    )

    companion object {
        private const val ADB_PORT = 15037
        @Volatile private var instance: DeviceHost? = null
        @Synchronized fun start(context: Context) {
            if (instance != null) return
            val host = DeviceHost(context.applicationContext)
            host.service.start()
            val config = File(context.noBackupFilesDir, "device-host.json")
            val temporary = File(context.noBackupFilesDir, "device-host.json.tmp")
            temporary.writeText(JSONObject().put("url", "http://127.0.0.1:${host.service.port}").put("token", host.token).toString())
            temporary.setReadable(false, false)
            temporary.setWritable(false, false)
            temporary.setReadable(true, true)
            temporary.setWritable(true, true)
            check(temporary.renameTo(config)) { "Cannot publish native device endpoint" }
            instance = host
        }

        private fun randomToken(): String {
            val bytes = ByteArray(32)
            SecureRandom().nextBytes(bytes)
            return bytes.joinToString("") { "%02x".format(it.toInt() and 255) }
        }
    }

    private fun route(path: String, body: JSONObject): JSONObject = when (path) {
        "/status" -> status()
        "/shell" -> {
            val command = body.getString("command")
            require(command.isNotBlank() && command.length <= 262_144) { "Invalid command" }
            DeviceShell.requireBackgroundCommand(command)
            val backend = body.optString("backend", "root")
            val arguments = when (backend) {
                "root" -> listOf("su", "-c", command)
                "adb" -> { ensureAdbServer(); listOf(adb.path, "shell", command) }
                else -> throw IllegalArgumentException("Backend must be root or adb")
            }
            shell.execute(arguments, body.optLong("timeoutMs", 30_000), body.optString("id", java.util.UUID.randomUUID().toString()), environment)
        }
        "/shell/cancel" -> shell.cancel(body.getString("id"))
        "/adb/pair" -> {
            val code = body.getString("code")
            require(Regex("[0-9]{6}").matches(code)) { "Pairing code must have six digits" }
            adbCommand(listOf("pair", address(body.getString("address")), code))
        }
        "/adb/connect" -> adbCommand(listOf("connect", address(body.getString("address"))))
        "/adb/disconnect" -> adbCommand(listOf("disconnect") + if (body.optString("address").isBlank()) emptyList() else listOf(address(body.getString("address"))))
        "/apps" -> applications()
        "/display/create" -> synchronized(this) { startDisplay(body) }
        "/display/ensure" -> synchronized(this) {
            val active = displayStatus()
            if (active.optBoolean("active") && active.optInt("displayId") > 0) active else startDisplay(body)
        }
        "/display/preview" -> preview(body)
        "/display/frame", "/display/launch", "/display/input" -> synchronized(this) { displayRequest(path, body) }
        "/display/stop" -> synchronized(this) {
            if (body.has("expectedDisplayId")) {
                check(displayStatus().optInt("displayId", -1) == body.getInt("expectedDisplayId")) { "Virtual display changed" }
            }
            stopDisplay()
            JSONObject().put("stopped", true)
        }
        else -> throw IllegalArgumentException("Unknown device endpoint")
    }

    private fun address(value: String): String {
        require(value.length in 3..255 && Regex("[a-zA-Z0-9.\\[\\]:_-]+:[0-9]{1,5}").matches(value)) { "Use a host:port ADB address" }
        val port = value.substringAfterLast(':').toInt()
        require(port in 1..65535) { "Invalid ADB port" }
        return value
    }

    private fun adbCommand(args: List<String>, timeoutMs: Long = 30_000): JSONObject {
        ensureAdbServer()
        return shell.execute(listOf(adb.path) + args, timeoutMs, environment = environment)
    }

    private fun ensureAdbServer() = synchronized(adbLock) {
        if (adbServer?.isAlive == true) return@synchronized
        require(adb.canExecute()) { "The APK does not contain an executable ADB client" }
        val log = StringBuilder()
        val server = ProcessBuilder(adb.path, "-P", ADB_PORT.toString(), "nodaemon", "server")
            .redirectErrorStream(true).apply { environment().putAll(this@DeviceHost.environment) }.start()
        Thread({
            server.inputStream.bufferedReader().useLines { lines ->
                lines.forEach { line -> synchronized(log) { if (log.length < 4096) log.append(line.take(4096 - log.length)).append('\n') } }
            }
        }, "bambao-adb-log").apply { isDaemon = true; start() }
        val deadline = android.os.SystemClock.elapsedRealtime() + 5000
        while (server.isAlive && android.os.SystemClock.elapsedRealtime() < deadline) {
            try {
                Socket().use { it.connect(InetSocketAddress("127.0.0.1", ADB_PORT), 200) }
                adbServer = server
                return@synchronized
            } catch (_: java.io.IOException) {
                Thread.sleep(50)
            }
        }
        server.destroyForcibly()
        throw IllegalStateException("Cannot start the local ADB server. ${synchronized(log) { log.toString().trim() }}")
    }

    private fun status(): JSONObject {
        val root = try {
            val result = shell.execute(listOf("su", "-c", "id"), 8_000, environment = environment)
            JSONObject().put("available", true).put("authorized", result.getInt("exitCode") == 0 && result.getString("stdout").contains("uid=0"))
                .put("identity", result.getString("stdout").trim()).put("error", result.getString("stderr").trim())
        } catch (error: Exception) {
            JSONObject().put("available", false).put("authorized", false).put("error", error.message)
        }
        val adbStatus = try {
            val result = adbCommand(listOf("devices", "-l"), 5000)
            val devices = JSONArray()
            result.getString("stdout").lineSequence().drop(1).filter { it.isNotBlank() }.forEach { devices.put(it.trim()) }
            val available = result.getInt("exitCode") == 0
            result.put("available", available).put("devices", devices)
            if (!available) result.put("error", result.getString("stderr").trim().ifEmpty { "ADB did not start" })
            result
        } catch (error: Exception) { JSONObject().put("available", false).put("error", error.message) }
        val display = synchronized(this) { displayStatus() }
        return JSONObject().put("root", root).put("adb", adbStatus).put("display", display)
            .put("storageAccess", Build.VERSION.SDK_INT < 30 || android.os.Environment.isExternalStorageManager())
            .put("sdk", Build.VERSION.SDK_INT)
    }

    @Suppress("DEPRECATION")
    private fun applications(): JSONObject {
        val manager = context.packageManager
        val apps = manager.getInstalledPackages(0).mapNotNull { info ->
            val app = info.applicationInfo ?: return@mapNotNull null
            JSONObject().put("packageName", info.packageName).put("label", manager.getApplicationLabel(app).toString())
                .put("versionName", info.versionName ?: "").put("system", app.flags and ApplicationInfo.FLAG_SYSTEM != 0)
        }.sortedBy { it.getString("label").lowercase() }
        return JSONObject().put("apps", JSONArray(apps))
    }

    private fun displayStatus(): JSONObject = try {
        if (displayWorker?.process?.isAlive == true) displayRequest("/status", JSONObject()) else JSONObject().put("active", false)
    } catch (error: Exception) {
        JSONObject().put("active", false).put("error", error.message)
    }

    private fun startDisplay(body: JSONObject): JSONObject {
        require(Build.VERSION.SDK_INT >= 30) { "Virtual displays require Android 11 or newer" }
        stopDisplay()
        val displayPort = ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val displayToken = randomToken()
        val command = "export CLASSPATH=${DeviceShell.quote(context.applicationInfo.sourceDir)}; exec /system/bin/app_process /system/bin ${DisplayWorker::class.java.name} $displayPort $displayToken ${android.os.Process.myPid()}"
        val failures = mutableListOf<String>()
        // Magisk/KernelSU normally accept a numeric UID. A root fallback supports other su implementations.
        for (args in listOf(listOf("su", "2000", "-c", command), listOf("su", "-c", command))) {
            synchronized(displayLog) { displayLog.setLength(0) }
            val process = try { ProcessBuilder(args).redirectErrorStream(true).start() }
            catch (error: Exception) { failures.add(error.message ?: "Cannot run su"); continue }
            displayWorker = DisplayProcess(process, displayPort, displayToken)
            Thread({
                process.inputStream.bufferedReader().useLines { lines -> lines.forEach { line -> synchronized(displayLog) { if (displayLog.length < 16_384) displayLog.append(line).append('\n') } } }
            }, "bambao-display-log").apply { isDaemon = true; start() }
            val deadline = android.os.SystemClock.elapsedRealtime() + 12_000
            while (process.isAlive && android.os.SystemClock.elapsedRealtime() < deadline) {
                try {
                    displayRequest("/status", JSONObject())
                    try {
                        return displayRequest("/display/create", body)
                    } catch (error: Exception) {
                        failures.add(error.message ?: "Virtual display creation failed")
                        break
                    }
                } catch (error: Exception) {
                    if (error !is java.io.IOException) {
                        failures.add(error.message ?: "Display startup failed")
                        break
                    }
                    Thread.sleep(100)
                }
            }
            failures.add(synchronized(displayLog) { displayLog.toString() })
            stopDisplay()
        }
        throw IllegalStateException("Cannot start privileged display service. ${failures.joinToString("\n")}")
    }

    /** Preview reads can continue while an app launch or input is outstanding. */
    private fun preview(body: JSONObject): JSONObject {
        val worker = displayWorker
        if (worker?.process?.isAlive != true) return JSONObject().put("active", false)
        return try {
            displayRequest("/display/preview", body, worker)
        } catch (error: Exception) {
            if (!worker.process.isAlive || worker !== displayWorker) JSONObject().put("active", false) else throw error
        }
    }

    private fun displayRequest(path: String, body: JSONObject, worker: DisplayProcess? = displayWorker): JSONObject {
        check(worker?.process?.isAlive == true) { "The virtual display service is disconnected. Create a display again." }
        val connection = URL("http://127.0.0.1:${worker.port}$path").openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = 1000
            connection.readTimeout = if (path == "/display/preview") 2500 else 20_000
            connection.setRequestProperty("Authorization", "Bearer ${worker.token}")
            connection.setRequestProperty("Content-Type", "application/json")
            connection.doOutput = true
            connection.outputStream.use { it.write(body.toString().toByteArray()) }
            val status = connection.responseCode
            val stream = if (status == 200) connection.inputStream else connection.errorStream
            val result = JSONObject(stream.bufferedReader().use { it.readText() })
            check(status == 200) { result.optString("error", "Display service failed") }
            return result
        } finally { connection.disconnect() }
    }

    private fun stopDisplay() {
        val worker = displayWorker
        if (worker != null) {
            val process = worker.process
            try {
                if (process.isAlive) displayRequest("/display/stop", JSONObject(), worker)
            } catch (_: Exception) { }
            process.destroy()
            if (!process.waitFor(1000, TimeUnit.MILLISECONDS)) process.destroyForcibly()
        }
        displayWorker = null
    }
}
