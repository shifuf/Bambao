package __PACKAGE__

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

class DeviceShell {
    private class Job {
        @Volatile var process: Process? = null
        @Volatile var cancelled = false
    }
    private val running = ConcurrentHashMap<String, Job>()
    private val cancelled = LinkedHashMap<String, Long>()

    companion object {
        fun quote(value: String): String = "'" + value.replace("'", "'\\''") + "'"
        fun requireBackgroundCommand(command: String) {
            val ui = Regex("(?:^|[\\s;'\"`|&()])(?:/[^\\s;'\"`|&()]+/)?(?:am\\s+start(?:-activity)?|cmd\\s+activity\\s+start(?:-activity)?|monkey|input|screencap|screenrecord)(?=\\s|$)", RegexOption.IGNORE_CASE)
            require(!ui.containsMatchIn(command)) { "Use phone_apps and phone_display for app launches and GUI input. Main-screen operation is disabled." }
        }
    }

    fun cancel(id: String): JSONObject {
        validateId(id)
        val job = synchronized(running) {
            cancelled[id] = System.currentTimeMillis()
            pruneCancelled()
            running[id]?.also { it.cancelled = true }
        }
        job?.process?.let { terminate(it) }
        return JSONObject().put("cancelled", true).put("running", job != null)
    }

    fun execute(arguments: List<String>, timeoutMs: Long = 30_000, id: String = java.util.UUID.randomUUID().toString(), environment: Map<String, String> = emptyMap()): JSONObject {
        validateId(id)
        val job = Job()
        synchronized(running) {
            pruneCancelled()
            if (cancelled.containsKey(id)) return JSONObject().put("stdout", "").put("stderr", "Command was cancelled before starting").put("exitCode", 130).put("cancelled", true)
            require(running.putIfAbsent(id, job) == null) { "Command ID is already running" }
        }
        val builder = ProcessBuilder(arguments)
        builder.environment().putAll(environment)
        val process = try { builder.start() } catch (error: Exception) { running.remove(id, job); throw error }
        job.process = process
        if (job.cancelled) terminate(process)
        val stdout = Capture(process.inputStream)
        val stderr = Capture(process.errorStream)
        val outThread = Thread(stdout, "bambao-command-out").apply { isDaemon = true; start() }
        val errThread = Thread(stderr, "bambao-command-err").apply { isDaemon = true; start() }
        var timedOut = false
        try {
            if (!process.waitFor(timeoutMs.coerceIn(100, 600_000), TimeUnit.MILLISECONDS)) {
                timedOut = true
                terminate(process)
            }
            outThread.join(1500)
            errThread.join(1500)
            return JSONObject()
                .put("stdout", stdout.text())
                .put("stderr", stderr.text())
                .put("exitCode", if (timedOut) 124 else if (job.cancelled || process.isAlive) 130 else process.exitValue())
                .put("cancelled", job.cancelled)
                .put("timedOut", timedOut)
                .put("truncated", stdout.truncated || stderr.truncated)
        } finally {
            running.remove(id, job)
            if (process.isAlive) terminate(process)
            try { process.inputStream.close() } catch (_: Exception) { }
            try { process.errorStream.close() } catch (_: Exception) { }
        }
    }

    private fun validateId(id: String) {
        require(id.length in 1..128 && id.all { it.code in 33..126 }) { "Command IDs must contain 1 to 128 printable ASCII characters" }
    }

    private fun pruneCancelled() {
        val cutoff = System.currentTimeMillis() - 60_000
        val iterator = cancelled.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            if (entry.value < cutoff || cancelled.size > 256) iterator.remove()
        }
    }

    private fun terminate(process: Process) {
        // Capture children before killing their parent. Root su children are reaped through a
        // separate su invocation because an app UID cannot signal a privileged descendant.
        val pid = try {
            process.javaClass.getMethod("pid").invoke(process)?.toString()
        } catch (_: Exception) {
            Regex("pid=(\\d+)").find(process.toString())?.groupValues?.get(1)
        }
        if (pid != null) {
            val script = "walk() { for c in \$(cat /proc/\$1/task/\$1/children 2>/dev/null); do walk \$c; done; kill -KILL \$1 2>/dev/null; }; walk $pid"
            try {
                ProcessBuilder("su", "-c", script).start().let { killer ->
                    if (!killer.waitFor(1500, TimeUnit.MILLISECONDS)) killer.destroyForcibly()
                }
            } catch (_: Exception) { }
        }
        process.destroy()
        if (!process.waitFor(500, TimeUnit.MILLISECONDS)) process.destroyForcibly()
    }

    private class Capture(private val input: InputStream) : Runnable {
        private val data = ByteArrayOutputStream()
        @Volatile var truncated = false
        override fun run() {
            val buffer = ByteArray(8192)
            try {
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    synchronized(data) {
                        val accepted = count.coerceAtMost(1_048_576 - data.size())
                        data.write(buffer, 0, accepted)
                        if (accepted != count) truncated = true
                    }
                }
            } catch (_: Exception) { }
        }
        fun text(): String = synchronized(data) { data.toString("UTF-8") }
    }
}
