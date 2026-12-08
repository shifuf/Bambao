package __PACKAGE__

import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.concurrent.Executors

/** Small private IPC server. Credentials are never accepted from URLs or browser cookies. */
class DeviceHttp(private val token: String, port: Int = 0, private val route: (String, JSONObject) -> JSONObject) {
    private val server = ServerSocket(port, 8, InetAddress.getByName("127.0.0.1"))
    // Shell requests may live for minutes. Keep cancellation/status independent of those
    // requests, while bounding unauthenticated connections that can wait on HTTP headers.
    private val slots = java.util.concurrent.Semaphore(32)
    private val clients = Executors.newCachedThreadPool { task -> Thread(task, "bambao-device-request").apply { isDaemon = true } }
    val port: Int get() = server.localPort

    fun start() {
        Thread({
            while (!server.isClosed) {
                try {
                    val socket = server.accept()
                    if (slots.tryAcquire()) {
                        clients.execute { try { serve(socket) } finally { slots.release() } }
                    } else socket.close()
                } catch (error: Exception) {
                    if (!server.isClosed) android.util.Log.w("BambaoDevice", "IPC accept failed", error)
                }
            }
        }, "bambao-device-ipc").apply { isDaemon = true; start() }
    }

    fun close() {
        server.close()
        clients.shutdownNow()
    }

    private fun serve(socket: Socket) {
        socket.use {
            socket.soTimeout = 15_000
            var status = 200
            val result = try {
                val input = BufferedInputStream(socket.getInputStream())
                var headerBytes = 0
                fun line(): String {
                    val data = ByteArrayOutputStream()
                    while (true) {
                        val value = input.read()
                        require(value >= 0) { "Incomplete HTTP header" }
                        require(++headerBytes <= 16_384) { "HTTP header too large" }
                        if (value == 10) break
                        if (value != 13) data.write(value)
                    }
                    return data.toString("US-ASCII")
                }
                val request = line().split(' ')
                require(request.size == 3 && request[0] == "POST") { "Only POST is supported" }
                val headers = mutableMapOf<String, String>()
                while (true) {
                    val value = line()
                    if (value.isEmpty()) break
                    val separator = value.indexOf(':')
                    require(separator > 0) { "Malformed HTTP header" }
                    headers[value.substring(0, separator).lowercase()] = value.substring(separator + 1).trim()
                }
                val supplied = headers["authorization"] ?: ""
                if (!MessageDigest.isEqual(supplied.toByteArray(), "Bearer $token".toByteArray())) {
                    status = 401
                    JSONObject().put("error", "Unauthorized")
                } else {
                    require(!headers.containsKey("origin")) { "Browser origins cannot call device IPC" }
                    require(!headers.containsKey("transfer-encoding")) { "Transfer encoding is unsupported" }
                    val size = headers["content-length"]?.toIntOrNull() ?: 0
                    require(size in 0..1_048_576) { "Request body too large" }
                    val body = ByteArray(size)
                    var offset = 0
                    while (offset < size) {
                        val read = input.read(body, offset, size - offset)
                        require(read > 0) { "Incomplete request body" }
                        offset += read
                    }
                    route(request[1], if (body.isEmpty()) JSONObject() else JSONObject(String(body, Charsets.UTF_8)))
                }
            } catch (error: Throwable) {
                status = 400
                JSONObject().put("error", error.message ?: error.cause?.message ?: error.javaClass.simpleName)
            }
            try {
                val body = result.toString().toByteArray(Charsets.UTF_8)
                val output = socket.getOutputStream()
                output.write("HTTP/1.1 $status ${if (status == 200) "OK" else "Error"}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${body.size}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n".toByteArray())
                output.write(body)
                output.flush()
            } catch (_: Exception) {
                // The caller may cancel its request while the device command finishes.
            }
        }
    }
}
