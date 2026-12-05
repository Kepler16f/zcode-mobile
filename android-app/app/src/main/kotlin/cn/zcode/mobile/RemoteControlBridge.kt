package cn.zcode.mobile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.webkit.JavascriptInterface
import android.webkit.WebStorage
import android.webkit.WebView
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * 官方远控 URL 白名单与元数据解析（Kotlin / JS 双层一致口径）。
 *
 * 只放行官方 https://zcode.z.ai 的 /remote（含 /remote/v3、/remote/v4、/cn/remote 等）路径，
 * 避免恶意二维码把官方 JWT 凭据诱导注入到非官方域名或其它业务路径。
 */
object RemoteControlUrlPolicy {
    private val TRUSTED_REMOTE_HOSTS = setOf("zcode.z.ai")
    private val CONTAINER_AUTH_HOSTS = setOf(
        "zcode.z.ai",
        "bigmodel.cn",
        "open.bigmodel.cn",
        "chat.z.ai",
        "accounts.z.ai",
        "z.ai",
    )
    const val DEFAULT_REMOTE_URL = "https://zcode.z.ai/remote"
    const val TRUSTED_REMOTE_ORIGIN = "https://zcode.z.ai"

    fun isTrustedRemoteControlUrl(rawUrl: String?): Boolean {
        val text = rawUrl?.trim() ?: return false
        if (text.isEmpty()) return false
        val uri = runCatching { Uri.parse(text) }.getOrNull() ?: return false
        if (!uri.scheme.equals("https", ignoreCase = true)) return false
        val host = uri.host?.lowercase() ?: return false
        if (host !in TRUSTED_REMOTE_HOSTS) return false
        if (uri.port != -1 && uri.port != 443) return false
        if (!uri.userInfo.isNullOrEmpty()) return false
        val path = uri.path ?: return false
        if (path.contains("..")) return false
        return path == "/remote" ||
            path.startsWith("/remote/") ||
            path == "/cn/remote" ||
            path.startsWith("/cn/remote/")
    }

    /** 容器内允许加载的地址：官方远控页 + 官方 OAuth 登录/回跳域，其余外链交给系统浏览器。 */
    fun isAllowedInContainerUrl(rawUrl: String?): Boolean {
        if (isTrustedRemoteControlUrl(rawUrl)) return true
        val text = rawUrl?.trim() ?: return false
        val uri = runCatching { Uri.parse(text) }.getOrNull() ?: return false
        if (!uri.scheme.equals("https", ignoreCase = true)) return false
        val host = uri.host?.lowercase() ?: return false
        if (uri.port != -1 && uri.port != 443) return false
        if (!uri.userInfo.isNullOrEmpty()) return false
        return host in CONTAINER_AUTH_HOSTS ||
            host.endsWith(".z.ai") ||
            host.endsWith(".bigmodel.cn")
    }

    /** 从实测远控 URL（?name=HUAWEI-Matebook-E-go&mid=...）提取友好的设备展示名。 */
    fun extractDeviceTitle(rawUrl: String?): String? {
        val text = rawUrl?.trim() ?: return null
        val uri = runCatching { Uri.parse(text) }.getOrNull() ?: return null
        val name = uri.getQueryParameter("name")?.trim()
        if (!name.isNullOrEmpty()) return name.take(48)
        val mid = uri.getQueryParameter("mid")?.trim()
        if (!mid.isNullOrEmpty()) return "Desktop ${mid.take(8)}"
        return null
    }

    /** 日志脱敏：抹去 sid 等会话凭证参数，避免在崩溃/诊断日志中暴露。 */
    fun redactUrl(rawUrl: String?): String {
        val text = rawUrl?.trim() ?: return ""
        val uri = runCatching { Uri.parse(text) }.getOrNull() ?: return "<invalid-url>"
        val builder = uri.buildUpon().clearQuery()
        for (key in uri.queryParameterNames) {
            val value = if (key.equals("sid", ignoreCase = true) ||
                key.equals("token", ignoreCase = true) ||
                key.equals("code", ignoreCase = true)
            ) "***" else uri.getQueryParameter(key).orEmpty()
            builder.appendQueryParameter(key, value)
        }
        return builder.build().toString()
    }
}

/**
 * 远程控制桌面原生桥（window.zcodeRemoteControl）。
 *
 * 职责严格收敛：
 *  1. 校验官方远控 URL 白名单并拉起独立隔离的 RemoteControlActivity（零本机敏感桥）；
 *  2. 拉起内置轻量 Camera2 + ZXing 二维码扫描页 QrScanActivity 并通过 __zcodeRemoteQrScanned 回传结果；
 *  3. 按源清理 https://zcode.z.ai 远控存储（绝不调用 WebStorage.deleteAllData 误伤主 WebView）。
 */
class RemoteControlBridge(
    private val activity: Activity,
    private val webViewProvider: () -> WebView?,
) {
    @Volatile
    private var activeScanRequest: String? = null
    private val relaySockets = ConcurrentHashMap<String, NativeRelayWebSocketSession>()

    @JavascriptInterface
    fun open(request: String): String {
        val json = runCatching { JSONObject(request) }.getOrNull()
            ?: return fail("远控参数不是合法 JSON")
        val url = json.optString("url").trim()
        if (!RemoteControlUrlPolicy.isTrustedRemoteControlUrl(url)) {
            return fail("仅支持打开官方远控地址（https://zcode.z.ai/remote/...）")
        }
        val script = json.optString("script").takeIf { it.isNotBlank() }
        val title = json.optString("title").trim().takeIf { it.isNotEmpty() }
            ?: RemoteControlUrlPolicy.extractDeviceTitle(url)
        val hasDark = json.has("dark")
        val dark = if (hasDark) json.optBoolean("dark", true) else null

        RemoteControlActivity.pendingAuthScript = script
        activity.runOnUiThread {
            val intent = Intent(activity, RemoteControlActivity::class.java).apply {
                putExtra(RemoteControlActivity.EXTRA_URL, url)
                if (title != null) putExtra(RemoteControlActivity.EXTRA_TITLE, title)
                if (dark != null) putExtra(RemoteControlActivity.EXTRA_DARK, dark)
            }
            activity.startActivity(intent)
        }
        return JSONObject().put("ok", true).toString()
    }

    @JavascriptInterface
    @Synchronized
    fun scanQr(requestId: String): String {
        if (requestId.isBlank() || activeScanRequest != null) {
            return JSONObject()
                .put("started", false)
                .put("error", "已有二维码扫描正在进行")
                .toString()
        }
        activeScanRequest = requestId
        activity.runOnUiThread {
            if (activeScanRequest != requestId) return@runOnUiThread
            try {
                val intent = Intent(activity, QrScanActivity::class.java)
                activity.startActivityForResult(intent, REQUEST_CODE_SCAN_QR)
            } catch (e: Exception) {
                deliverScanResult(
                    JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", "无法启动扫码页面：${e.message ?: e.javaClass.simpleName}"),
                )
            }
        }
        return JSONObject().put("started", true).toString()
    }

    @JavascriptInterface
    @Synchronized
    fun cancelScanQr(requestId: String) {
        if (activeScanRequest == requestId) {
            activeScanRequest = null
        }
    }

    @JavascriptInterface
    fun close(): String {
        activity.runOnUiThread {
            RemoteControlActivity.activeActivity?.let { target ->
                if (!target.isFinishing && !target.isDestroyed) {
                    target.finish()
                }
            }
        }
        return JSONObject().put("ok", true).toString()
    }

    @JavascriptInterface
    fun isOpen(): Boolean {
        val current = RemoteControlActivity.activeActivity ?: return false
        return !current.isFinishing && !current.isDestroyed
    }

    @JavascriptInterface
    fun clearSessionData(): String {
        RemoteControlActivity.pendingAuthScript = null
        activity.runOnUiThread {
            // 只按源清理官方远控域存储，严禁调用 deleteAllData() 误删主界面 appassets 数据。
            runCatching {
                WebStorage.getInstance().deleteOrigin(RemoteControlUrlPolicy.TRUSTED_REMOTE_ORIGIN)
            }
        }
        return JSONObject().put("ok", true).toString()
    }

    @JavascriptInterface
    fun wsConnect(socketId: String, url: String): String {
        val id = socketId.trim()
        val target = url.trim()
        if (id.isEmpty()) return fail("socketId 不能为空")
        if (!RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl(target)) {
            return fail("仅支持连接官方远控中转服务（wss://zcode.z.ai/ws）")
        }
        relaySockets.remove(id)?.close(1000, "replaced")
        val session = NativeRelayWebSocketSession(
            socketId = id,
            url = target,
            listener = object : NativeRelayWebSocketSession.Listener {
                override fun onOpen(socketId: String) {
                    deliverWsEvent(JSONObject().put("id", socketId).put("type", "open"))
                }

                override fun onMessage(socketId: String, text: String) {
                    deliverWsEvent(
                        JSONObject().put("id", socketId).put("type", "message").put("data", text),
                    )
                }

                override fun onError(socketId: String, message: String) {
                    deliverWsEvent(
                        JSONObject().put("id", socketId).put("type", "error").put("message", message),
                    )
                }

                override fun onClose(socketId: String, code: Int, reason: String) {
                    relaySockets.remove(socketId)
                    deliverWsEvent(
                        JSONObject()
                            .put("id", socketId)
                            .put("type", "close")
                            .put("code", code)
                            .put("reason", reason),
                    )
                }
            },
        )
        relaySockets[id] = session
        session.start()
        return JSONObject().put("ok", true).toString()
    }

    @JavascriptInterface
    fun wsSend(socketId: String, text: String): String {
        val session = relaySockets[socketId.trim()] ?: return fail("WebSocket 会话不存在或已关闭")
        val ok = session.sendText(text)
        return if (ok) JSONObject().put("ok", true).toString() else fail("WebSocket 发送失败")
    }

    @JavascriptInterface
    fun wsClose(socketId: String, code: Int, reason: String): String {
        val session = relaySockets.remove(socketId.trim())
        session?.close(code, reason)
        return JSONObject().put("ok", true).toString()
    }

    fun closeAllSockets() {
        for ((id, session) in relaySockets.entries.toList()) {
            relaySockets.remove(id)
            runCatching { session.close(1001, "going away") }
        }
    }

    private fun deliverWsEvent(payload: JSONObject) {
        val quoted = JSONObject.quote(payload.toString())
        activity.runOnUiThread {
            if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
            val wv = webViewProvider() ?: return@runOnUiThread
            runCatching {
                wv.evaluateJavascript(
                    "window.__zcodeRemoteWsEvent&&window.__zcodeRemoteWsEvent($quoted)",
                    null,
                )
            }
        }
    }

    /** MainActivity.onActivityResult 转发口。返回 true 表示已消费。 */
    fun handleResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode != REQUEST_CODE_SCAN_QR) return false
        val requestId = synchronized(this) {
            val id = activeScanRequest
            activeScanRequest = null
            id
        } ?: return true

        val payload = JSONObject().put("requestId", requestId)
        if (resultCode == Activity.RESULT_OK) {
            val scanned = data?.getStringExtra(QrScanActivity.EXTRA_SCANNED_URL)?.trim().orEmpty()
            if (RemoteControlUrlPolicy.isTrustedRemoteControlUrl(scanned)) {
                payload.put("ok", true).put("url", scanned)
            } else {
                payload.put("ok", false).put("error", "扫描结果不是有效的 ZCode 官方远控链接")
            }
        } else {
            val error = data?.getStringExtra(QrScanActivity.EXTRA_ERROR)?.trim()
            if (!error.isNullOrEmpty()) {
                payload.put("ok", false).put("error", error)
            } else {
                payload.put("ok", false).put("cancelled", true)
            }
        }
        deliverScanResult(payload)
        return true
    }

    private fun deliverScanResult(payload: JSONObject) {
        synchronized(this) {
            val id = payload.optString("requestId")
            if (activeScanRequest == id) activeScanRequest = null
        }
        val quoted = JSONObject.quote(payload.toString())
        activity.runOnUiThread {
            val wv = webViewProvider() ?: return@runOnUiThread
            runCatching {
                wv.evaluateJavascript(
                    "window.__zcodeRemoteQrScanned&&window.__zcodeRemoteQrScanned($quoted)",
                    null,
                )
            }
        }
    }

    private fun fail(message: String): String =
        JSONObject().put("ok", false).put("error", message).toString()

    companion object {
        const val REQUEST_CODE_SCAN_QR = 42_719
    }
}
