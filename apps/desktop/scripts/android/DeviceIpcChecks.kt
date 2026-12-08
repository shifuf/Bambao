package __PACKAGE__

import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Standalone JVM regression checks, deliberately excluded from generated APK sources. */
object DeviceIpcChecks {
    @JvmStatic fun main(args: Array<String>) {
        if (args.firstOrNull() == "child") {
            when (args.getOrNull(1)) {
                "output" -> { repeat(300) { println("x".repeat(8192)); System.err.println("e".repeat(8192)) } }
                "wait" -> Thread.sleep(30_000)
                else -> { println("command-output"); System.err.println("command-error") }
            }
            return
        }
        for (command in listOf("am start -n com.android.settings/.Settings", "su -c 'am start --display 0'", "adb shell input tap 1 2", "cmd activity start-activity", "monkey -p com.android.settings 1")) {
            check(runCatching { DeviceShell.requireBackgroundCommand(command) }.isFailure) { "Main-screen command was accepted" }
        }
        for (command in listOf("id", "dumpsys activity activities", "pm list packages", "./gradlew assembleDebug")) DeviceShell.requireBackgroundCommand(command)
        val occupied = java.util.concurrent.CountDownLatch(4)
        val release = java.util.concurrent.CountDownLatch(1)
        val server = DeviceHttp("private-test-token") { path, _ ->
            if (path == "/blocked") {
                occupied.countDown()
                release.await(10, TimeUnit.SECONDS)
            } else require(path == "/status") { "Unknown route" }
            JSONObject().put("ok", true)
        }
        server.start()
        try {
            fun request(token: String?, path: String = "/status"): Pair<Int, JSONObject> {
                val connection = URL("http://127.0.0.1:${server.port}$path").openConnection() as HttpURLConnection
                try {
                    connection.requestMethod = "POST"
                    connection.doOutput = true
                    connection.readTimeout = 2000
                    if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
                    connection.outputStream.use { it.write("{}".toByteArray()) }
                    val status = connection.responseCode
                    val stream = if (status < 400) connection.inputStream else connection.errorStream
                    return status to JSONObject(stream.bufferedReader().use { it.readText() })
                } finally { connection.disconnect() }
            }
            check(request(null).first == 401) { "Missing credentials were accepted" }
            check(request("wrong-token").first == 401) { "Incorrect credentials were accepted" }
            check(request("private-test-token").let { it.first == 200 && it.second.getBoolean("ok") })
            // HttpURLConnection filters Origin on some JDKs. Enable the actual browser header for this check.
            val raw = java.net.Socket("127.0.0.1", server.port)
            raw.use {
                it.getOutputStream().write("POST /status HTTP/1.1\r\nAuthorization: Bearer private-test-token\r\nOrigin: https://untrusted.example\r\nContent-Length: 2\r\n\r\n{}".toByteArray())
                check(it.getInputStream().bufferedReader().readLine().contains("400")) { "Browser Origin was accepted" }
            }
            val occupiedClients = Executors.newFixedThreadPool(4)
            try {
                repeat(4) { occupiedClients.submit { request("private-test-token", "/blocked") } }
                check(occupied.await(3, TimeUnit.SECONDS)) { "Long-running requests were not started" }
                check(request("private-test-token").first == 200) { "Long-running commands blocked the control channel" }
            } finally {
                release.countDown()
                occupiedClients.shutdown()
                occupiedClients.awaitTermination(3, TimeUnit.SECONDS)
            }
        } finally { server.close() }

        val shell = DeviceShell()
        val java = File(System.getProperty("java.home"), "bin/java" + if (System.getProperty("os.name", "").startsWith("Windows")) ".exe" else "").path
        val child = listOf(java, "-cp", System.getProperty("java.class.path"), DeviceIpcChecks::class.java.name, "child")
        val basic = shell.execute(child, 5000)
        check(basic.getInt("exitCode") == 0 && basic.getString("stdout").contains("command-output") && basic.getString("stderr").contains("command-error"))
        val large = shell.execute(child + "output", 10_000)
        check(large.getBoolean("truncated"))
        check(large.getString("stdout").length <= 1_048_576 && large.getString("stderr").length <= 1_048_576)
        val timed = shell.execute(child + "wait", 200)
        check(timed.getInt("exitCode") == 124 && timed.getBoolean("timedOut"))
        val executor = Executors.newSingleThreadExecutor()
        try {
            val pending = executor.submit<JSONObject> { shell.execute(child + "wait", 30_000, "cancel-test") }
            Thread.sleep(500)
            check(shell.cancel("cancel-test").getBoolean("cancelled"))
            check(pending.get(5, TimeUnit.SECONDS).getInt("exitCode") != 0)
            check(!shell.cancel("cancel-test").getBoolean("running"))
            shell.cancel("cancel-before-start")
            val early = shell.execute(listOf("this-executable-must-never-start"), 1000, "cancel-before-start")
            check(early.getInt("exitCode") == 130 && early.getBoolean("cancelled"))
        } finally { executor.shutdownNow() }
        println("PASS native IPC authentication, browser isolation, concurrent control, shell output bounds, timeout, cancellation including before-start")
    }
}
