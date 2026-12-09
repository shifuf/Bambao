package __PACKAGE__

import java.io.InputStream
import java.io.IOException

/** Drains a child process pipe without retaining unbounded output. */
internal fun readProcessLog(input: InputStream, log: StringBuilder, limit: Int) {
    try {
        input.bufferedReader().use { reader ->
            val buffer = CharArray(4096)
            while (true) {
                val count = reader.read(buffer)
                if (count < 0) break
                synchronized(log) {
                    val accepted = minOf(count, limit - log.length)
                    if (accepted > 0) log.append(buffer, 0, accepted)
                }
            }
        }
    } catch (_: IOException) {
        // Process.destroy() can close a pipe while this thread is still reading it.
    }
}
