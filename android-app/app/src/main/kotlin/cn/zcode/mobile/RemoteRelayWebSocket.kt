package cn.zcode.mobile

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * 官方远控 WebSocket 中转白名单（仅允许连接 wss://zcode.z.ai/api/v1/remote/ws2 与兼容路径 /ws）。
 *
 * 为什么不能直接用 WebView 内置 WebSocket：
 * 主 WebView 页面托管于 https://appassets.androidplatform.net，浏览器强制携带
 * `Origin: https://appassets.androidplatform.net`，官方边缘网关对非 zcode.z.ai Origin
 * 的 WebSocket 握手直接回 HTTP 403。原生 TLS Socket 发送 `Origin: https://zcode.z.ai`
 * 可正常完成 HTTP 101 升级，且完全在后台线程收发，绝不阻塞 JavaBridge/UI 线程。
 */
object RemoteRelayWebSocketPolicy {
    const val TRUSTED_WS_HOST = "zcode.z.ai"
    const val TRUSTED_ORIGIN = "https://zcode.z.ai"
    const val USER_AGENT = "ZCode/4.0.0"

    fun isAllowedRelayWsUrl(rawUrl: String?): Boolean {
        val text = rawUrl?.trim() ?: return false
        if (text.isEmpty()) return false
        val uri = runCatching { URI(text) }.getOrNull() ?: return false
        if (!"wss".equals(uri.scheme, ignoreCase = true)) return false
        val host = uri.host?.lowercase() ?: return false
        if (host != TRUSTED_WS_HOST) return false
        if (uri.port != -1 && uri.port != 443) return false
        if (!uri.userInfo.isNullOrEmpty()) return false
        val path = uri.rawPath ?: return false
        if (path.contains("..")) return false
        return path == "/api/v1/remote/ws2" || path == "/ws"
    }
}

/** RFC 6455 帧编解码工具（纯 JDK，便于单元测试直接验证）。 */
object RemoteRelayWebSocketFrame {
    const val OPCODE_CONTINUATION = 0x0
    const val OPCODE_TEXT = 0x1
    const val OPCODE_BINARY = 0x2
    const val OPCODE_CLOSE = 0x8
    const val OPCODE_PING = 0x9
    const val OPCODE_PONG = 0xA
    const val MAX_MESSAGE_BYTES = 16 * 1024 * 1024
    private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

    data class Frame(
        val fin: Boolean,
        val opcode: Int,
        val payload: ByteArray,
    )

    fun computeAcceptKey(secWebSocketKey: String): String {
        val digest = MessageDigest.getInstance("SHA-1")
            .digest((secWebSocketKey + WS_GUID).toByteArray(StandardCharsets.US_ASCII))
        return Base64.getEncoder().encodeToString(digest)
    }

    fun encodeFrame(
        opcode: Int,
        payload: ByteArray,
        masked: Boolean = true,
        fin: Boolean = true,
        maskKey: ByteArray? = null,
    ): ByteArray {
        val len = payload.size
        val header = ByteArrayOutputStream(14)
        header.write((if (fin) 0x80 else 0x00) or (opcode and 0x0F))
        val maskBit = if (masked) 0x80 else 0x00
        when {
            len <= 125 -> header.write(maskBit or len)
            len <= 65535 -> {
                header.write(maskBit or 126)
                header.write((len ushr 8) and 0xFF)
                header.write(len and 0xFF)
            }
            else -> {
                header.write(maskBit or 127)
                val len64 = len.toLong()
                for (shift in 56 downTo 0 step 8) {
                    header.write(((len64 ushr shift) and 0xFFL).toInt())
                }
            }
        }
        if (masked) {
            val key = maskKey ?: ByteArray(4).also { SecureRandom().nextBytes(it) }
            header.write(key, 0, 4)
            val out = ByteArray(header.size() + len)
            val hb = header.toByteArray()
            System.arraycopy(hb, 0, out, 0, hb.size)
            for (i in 0 until len) {
                out[hb.size + i] = (payload[i].toInt() xor key[i and 3].toInt()).toByte()
            }
            return out
        }
        val hb = header.toByteArray()
        val out = ByteArray(hb.size + len)
        System.arraycopy(hb, 0, out, 0, hb.size)
        System.arraycopy(payload, 0, out, hb.size, len)
        return out
    }

    fun readFrame(input: InputStream, maxBytes: Int = MAX_MESSAGE_BYTES): Frame {
        val b0 = input.read()
        if (b0 < 0) throw EOFException("WebSocket EOF")
        val b1 = input.read()
        if (b1 < 0) throw EOFException("WebSocket EOF")
        val fin = (b0 and 0x80) != 0
        val opcode = b0 and 0x0F
        val masked = (b1 and 0x80) != 0
        val len7 = b1 and 0x7F
        val payloadLen: Long = when (len7) {
            126 -> {
                val h = readExact(input, 2)
                (((h[0].toInt() and 0xFF) shl 8) or (h[1].toInt() and 0xFF)).toLong()
            }
            127 -> {
                val h = readExact(input, 8)
                var v = 0L
                for (i in 0 until 8) {
                    v = (v shl 8) or (h[i].toInt() and 0xFF).toLong()
                }
                v
            }
            else -> len7.toLong()
        }
        if (payloadLen < 0 || payloadLen > maxBytes.toLong()) {
            throw IOException("WebSocket frame exceeds limit: $payloadLen")
        }
        val maskKey = if (masked) readExact(input, 4) else null
        val payload = readExact(input, payloadLen.toInt())
        if (maskKey != null) {
            for (i in payload.indices) {
                payload[i] = (payload[i].toInt() xor maskKey[i and 3].toInt()).toByte()
            }
        }
        return Frame(fin = fin, opcode = opcode, payload = payload)
    }

    private fun readExact(input: InputStream, count: Int): ByteArray {
        val buf = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val n = input.read(buf, offset, count - offset)
            if (n < 0) throw EOFException("WebSocket unexpected EOF")
            offset += n
        }
        return buf
    }
}

/**
 * 单个原生远控 WebSocket 会话。所有网络读写在后台线程完成，不阻塞 JavaBridge / UI 线程。
 */
class NativeRelayWebSocketSession(
    private val socketId: String,
    private val url: String,
    private val listener: Listener,
) {
    interface Listener {
        fun onOpen(socketId: String)
        fun onMessage(socketId: String, text: String)
        fun onError(socketId: String, message: String)
        fun onClose(socketId: String, code: Int, reason: String)
    }

    private val closed = AtomicBoolean(false)
    private val writeExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "zcode-ws-write-$socketId").apply { isDaemon = true }
    }
    @Volatile
    private var socket: Socket? = null
    @Volatile
    private var output: OutputStream? = null

    fun start() {
        Thread({ runLoop() }, "zcode-ws-read-$socketId").apply {
            isDaemon = true
            start()
        }
    }

    fun sendText(text: String): Boolean {
        if (closed.get()) return false
        val bytes = text.toByteArray(StandardCharsets.UTF_8)
        if (bytes.size > RemoteRelayWebSocketFrame.MAX_MESSAGE_BYTES) return false
        return runCatching {
            writeExecutor.execute {
                if (closed.get()) return@execute
                val out = output ?: return@execute
                try {
                    val frame = RemoteRelayWebSocketFrame.encodeFrame(
                        opcode = RemoteRelayWebSocketFrame.OPCODE_TEXT,
                        payload = bytes,
                        masked = true,
                    )
                    out.write(frame)
                    out.flush()
                } catch (e: Exception) {
                    failAndClose(1006, e.message ?: "send failed")
                }
            }
            true
        }.getOrDefault(false)
    }

    fun close(code: Int = 1000, reason: String = "") {
        if (!closed.compareAndSet(false, true)) return
        val normalizedCode = if (code in 1000..4999) code else 1000
        val reasonBytes = reason.toByteArray(StandardCharsets.UTF_8).take(120).toByteArray()
        val payload = ByteArray(2 + reasonBytes.size)
        payload[0] = ((normalizedCode ushr 8) and 0xFF).toByte()
        payload[1] = (normalizedCode and 0xFF).toByte()
        System.arraycopy(reasonBytes, 0, payload, 2, reasonBytes.size)
        Thread({
            runCatching {
                output?.let { out ->
                    out.write(
                        RemoteRelayWebSocketFrame.encodeFrame(
                            opcode = RemoteRelayWebSocketFrame.OPCODE_CLOSE,
                            payload = payload,
                            masked = true,
                        ),
                    )
                    out.flush()
                }
            }
            runCatching { socket?.close() }
            runCatching { writeExecutor.shutdownNow() }
        }, "zcode-ws-close-$socketId").apply {
            isDaemon = true
            start()
        }
    }

    private fun runLoop() {
        var closeCode = 1006
        var closeReason = ""
        try {
            val uri = URI(url)
            val host = uri.host
            val port = if (uri.port > 0) uri.port else 443
            val rawPath = uri.rawPath.orEmpty().ifEmpty { "/" }
            val pathAndQuery = if (!uri.rawQuery.isNullOrEmpty()) "$rawPath?${uri.rawQuery}" else rawPath

            val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
            val ssl = factory.createSocket() as SSLSocket
            ssl.soTimeout = 15_000
            val params = ssl.sslParameters
            params.endpointIdentificationAlgorithm = "HTTPS"
            runCatching { params.serverNames = listOf(SNIHostName(host)) }
            ssl.sslParameters = params
            ssl.connect(InetSocketAddress(host, port), 15_000)
            ssl.startHandshake()
            ssl.soTimeout = 0
            socket = ssl

            val keyBytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
            val wsKey = Base64.getEncoder().encodeToString(keyBytes)
            val expectedAccept = RemoteRelayWebSocketFrame.computeAcceptKey(wsKey)

            val out = ssl.outputStream
            output = out
            val req = buildString {
                append("GET ").append(pathAndQuery).append(" HTTP/1.1\r\n")
                append("Host: ").append(host).append("\r\n")
                append("Upgrade: websocket\r\n")
                append("Connection: Upgrade\r\n")
                append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n")
                append("Sec-WebSocket-Version: 13\r\n")
                append("Origin: ").append(RemoteRelayWebSocketPolicy.TRUSTED_ORIGIN).append("\r\n")
                append("User-Agent: ").append(RemoteRelayWebSocketPolicy.USER_AGENT).append("\r\n")
                append("\r\n")
            }
            out.write(req.toByteArray(StandardCharsets.US_ASCII))
            out.flush()

            val input = BufferedInputStream(ssl.inputStream, 16384)
            val statusLine = readHttpLine(input) ?: throw IOException("Empty HTTP handshake response")
            val parts = statusLine.split(" ", limit = 3)
            val statusCode = parts.getOrNull(1)?.toIntOrNull() ?: 0
            val statusText = parts.getOrNull(2).orEmpty()
            var acceptHeader: String? = null
            while (true) {
                val line = readHttpLine(input) ?: throw IOException("Truncated HTTP handshake headers")
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) {
                    val name = line.substring(0, colon).trim()
                    if (name.equals("Sec-WebSocket-Accept", ignoreCase = true)) {
                        acceptHeader = line.substring(colon + 1).trim()
                    }
                }
            }
            if (statusCode != 101) {
                closeCode = if (statusCode in 400..599) 4000 + statusCode else 1006
                closeReason = "HTTP $statusCode $statusText".trim()
                if (!closed.get()) listener.onError(socketId, closeReason)
                return
            }
            if (acceptHeader != expectedAccept) {
                closeCode = 1002
                closeReason = "Invalid Sec-WebSocket-Accept"
                if (!closed.get()) listener.onError(socketId, closeReason)
                return
            }
            if (closed.get()) return
            listener.onOpen(socketId)

            val fragmented = ByteArrayOutputStream()
            var fragmentedOpcode = -1
            while (!closed.get()) {
                val frame = RemoteRelayWebSocketFrame.readFrame(input)
                when (frame.opcode) {
                    RemoteRelayWebSocketFrame.OPCODE_PING -> {
                        sendControlFrame(RemoteRelayWebSocketFrame.OPCODE_PONG, frame.payload)
                    }
                    RemoteRelayWebSocketFrame.OPCODE_PONG -> {
                        // keep-alive ack
                    }
                    RemoteRelayWebSocketFrame.OPCODE_CLOSE -> {
                        if (frame.payload.size >= 2) {
                            closeCode = ((frame.payload[0].toInt() and 0xFF) shl 8) or
                                (frame.payload[1].toInt() and 0xFF)
                            if (frame.payload.size > 2) {
                                closeReason = String(
                                    frame.payload,
                                    2,
                                    frame.payload.size - 2,
                                    StandardCharsets.UTF_8,
                                )
                            }
                        } else {
                            closeCode = 1000
                        }
                        sendControlFrame(RemoteRelayWebSocketFrame.OPCODE_CLOSE, frame.payload)
                        return
                    }
                    RemoteRelayWebSocketFrame.OPCODE_TEXT,
                    RemoteRelayWebSocketFrame.OPCODE_BINARY -> {
                        if (frame.fin) {
                            val text = String(frame.payload, StandardCharsets.UTF_8)
                            listener.onMessage(socketId, text)
                        } else {
                            fragmented.reset()
                            fragmentedOpcode = frame.opcode
                            fragmented.write(frame.payload)
                        }
                    }
                    RemoteRelayWebSocketFrame.OPCODE_CONTINUATION -> {
                        if (fragmentedOpcode != -1) {
                            if (fragmented.size() + frame.payload.size > RemoteRelayWebSocketFrame.MAX_MESSAGE_BYTES) {
                                throw IOException("Fragmented WebSocket message exceeds limit")
                            }
                            fragmented.write(frame.payload)
                            if (frame.fin) {
                                val text = String(fragmented.toByteArray(), StandardCharsets.UTF_8)
                                fragmented.reset()
                                fragmentedOpcode = -1
                                listener.onMessage(socketId, text)
                            }
                        }
                    }
                }
            }
        } catch (e: Exception) {
            if (!closed.get()) {
                closeCode = 1006
                closeReason = e.message ?: e.javaClass.simpleName
                listener.onError(socketId, closeReason)
            }
        } finally {
            val wasOpen = closed.compareAndSet(false, true)
            runCatching { socket?.close() }
            runCatching { writeExecutor.shutdownNow() }
            if (wasOpen || closeCode != 1000) {
                listener.onClose(socketId, closeCode, closeReason)
            } else {
                listener.onClose(socketId, 1000, closeReason)
            }
        }
    }

    private fun sendControlFrame(opcode: Int, payload: ByteArray) {
        if (closed.get()) return
        runCatching {
            writeExecutor.execute {
                val out = output ?: return@execute
                runCatching {
                    out.write(RemoteRelayWebSocketFrame.encodeFrame(opcode, payload, masked = true))
                    out.flush()
                }
            }
        }
    }

    private fun failAndClose(code: Int, reason: String) {
        if (closed.compareAndSet(false, true)) {
            runCatching { socket?.close() }
            runCatching { writeExecutor.shutdownNow() }
            listener.onError(socketId, reason)
            listener.onClose(socketId, code, reason)
        }
    }

    private fun readHttpLine(input: InputStream): String? {
        val out = ByteArrayOutputStream(128)
        while (true) {
            val b = input.read()
            if (b < 0) return if (out.size() == 0) null else out.toString("US-ASCII")
            if (b == '\n'.code) {
                val bytes = out.toByteArray()
                val end = if (bytes.isNotEmpty() && bytes[bytes.size - 1] == '\r'.code.toByte()) {
                    bytes.size - 1
                } else {
                    bytes.size
                }
                return String(bytes, 0, end, StandardCharsets.US_ASCII)
            }
            if (out.size() > 8192) throw IOException("HTTP header line too long")
            out.write(b)
        }
    }
}
