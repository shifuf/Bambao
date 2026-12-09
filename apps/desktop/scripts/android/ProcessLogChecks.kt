package __PACKAGE__

import java.io.ByteArrayInputStream
import java.io.InputStream
import java.io.InterruptedIOException

/** JVM checks for process pipes closing while the log collector is reading. */
object ProcessLogChecks {
    @JvmStatic fun main(args: Array<String>) {
        val closing = object : InputStream() {
            private var emitted = false
            override fun read(): Int = throw InterruptedIOException("read interrupted by close() on another thread")
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                if (emitted) return read()
                emitted = true
                val bytes = "worker started\n".toByteArray()
                bytes.copyInto(buffer, offset)
                return bytes.size
            }
        }
        val log = StringBuilder()
        var uncaught: Throwable? = null
        val collector = Thread({ readProcessLog(closing, log, 16_384) }, "bambao-display-log")
        collector.uncaughtExceptionHandler = Thread.UncaughtExceptionHandler { _, error -> uncaught = error }
        collector.start()
        collector.join(2000)
        check(!collector.isAlive) { "Log reader did not finish after pipe closure" }
        check(uncaught == null) { "Closing a process pipe escaped the log thread: $uncaught" }
        check(log.toString() == "worker started\n") { "Output before closure was lost" }

        val large = ByteArrayInputStream("x".repeat(80_000).toByteArray())
        val bounded = StringBuilder()
        readProcessLog(large, bounded, 4096)
        check(bounded.length == 4096 && large.available() == 0) { "The reader must bound stored output while draining the pipe" }

        val closeError = object : ByteArrayInputStream("done\n".toByteArray()) {
            override fun close() { throw InterruptedIOException("pipe closed") }
        }
        readProcessLog(closeError, StringBuilder(), 4096)
        println("PASS process log pipe interruption, reader close, output preservation and bounded draining")
    }
}
