package cn.zcode.mobile

import android.content.Intent
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.LinearLayout
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowEnvironment

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 30, 34])
class RemoteControlTest {

    @Before
    fun setupStorage() {
        ShadowEnvironment.addExternalDir("primary")
    }

    private val sampleV4Url =
        "https://zcode.z.ai/remote/v4?sid=d_5L3U7t2bVgyGoM3k5maYd5&mid=64e6cbfb-d887-4f55-840b-0e57a4b0c86f&name=HUAWEI-Matebook-E-go&app_version=4.0.0"

    @Test
    fun urlPolicyAcceptsOfficialRemoteAndRejectsUntrusted() {
        assertTrue(RemoteControlUrlPolicy.isTrustedRemoteControlUrl(sampleV4Url))
        assertTrue(RemoteControlUrlPolicy.isTrustedRemoteControlUrl("https://zcode.z.ai/remote"))
        assertTrue(RemoteControlUrlPolicy.isTrustedRemoteControlUrl("https://zcode.z.ai/remote/v3?sid=1"))
        assertTrue(RemoteControlUrlPolicy.isTrustedRemoteControlUrl("https://zcode.z.ai/cn/remote/v4"))

        assertFalse(RemoteControlUrlPolicy.isTrustedRemoteControlUrl("http://zcode.z.ai/remote/v4"))
        assertFalse(RemoteControlUrlPolicy.isTrustedRemoteControlUrl("https://evil.com/remote/v4"))
        assertFalse(RemoteControlUrlPolicy.isTrustedRemoteControlUrl("https://zcode.z.ai.evil.com/remote/v4"))
        assertFalse(RemoteControlUrlPolicy.isTrustedRemoteControlUrl("https://zcode.z.ai/coding-plan"))
        assertFalse(RemoteControlUrlPolicy.isTrustedRemoteControlUrl("https://zcode.z.ai/remote/../coding-plan"))
        assertFalse(RemoteControlUrlPolicy.isTrustedRemoteControlUrl("https://u:p@zcode.z.ai/remote/v4"))

        assertEquals("HUAWEI-Matebook-E-go", RemoteControlUrlPolicy.extractDeviceTitle(sampleV4Url))
        val redacted = RemoteControlUrlPolicy.redactUrl(sampleV4Url)
        assertFalse("脱敏结果不应包含原始 sid", redacted.contains("d_5L3U7t2bVgyGoM3k5maYd5"))
    }

    @Test
    fun mainActivityRegistersRemoteControlBridge() {
        Robolectric.buildActivity(MainActivity::class.java).use { controller ->
            val activity = controller.setup().get()
            val web = ((activity.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as FrameLayout)
                .getChildAt(0) as WebView)
            assertNotNull(shadowOf(web).getJavascriptInterface("zcodeRemoteControl"))
        }
    }

    @Test
    fun remoteControlActivityIsolatesAllLocalBridges() {
        val intent = Intent().apply {
            putExtra(RemoteControlActivity.EXTRA_URL, sampleV4Url)
            putExtra(RemoteControlActivity.EXTRA_DARK, true)
        }
        Robolectric.buildActivity(RemoteControlActivity::class.java, intent).use { controller ->
            val activity = controller.setup().get()
            assertFalse(activity.isFinishing)
            val root = activity.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as LinearLayout
            val webContainer = root.getChildAt(3) as LinearLayout
            val web = webContainer.getChildAt(0) as WebView
            assertEquals(sampleV4Url, web.url)
            assertFalse(web.settings.allowFileAccess)
            assertTrue(web.settings.allowContentAccess)
            // 隔离断言：远控 WebView 绝不能拿到任何本机敏感桥。
            for (sensitive in listOf(
                "zcodeFs",
                "zcodeTree",
                "zcodeExec",
                "zcodeSqlite",
                "zcodeCredentials",
                "zcodeModelHttp",
                "zcodeGitHttp",
                "zcodeDevice",
                "zcodeBrowser",
                "zcodeRemoteControl",
            )) {
                assertNull("远控容器不得暴露本机桥 $sensitive", shadowOf(web).getJavascriptInterface(sensitive))
            }
        }
    }

    @Test
    fun remoteControlActivityFinishesImmediatelyOnUntrustedUrl() {
        val intent = Intent().apply {
            putExtra(RemoteControlActivity.EXTRA_URL, "https://evil.example/remote/v4")
        }
        Robolectric.buildActivity(RemoteControlActivity::class.java, intent).use { controller ->
            val activity = controller.create().get()
            assertTrue("非官方远控地址必须直接拦截关闭", activity.isFinishing)
        }
    }

    @Test
    fun relayWebSocketPolicyAndFrameCodecWorkCorrectly() {
        assertTrue(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("wss://zcode.z.ai/api/v1/remote/ws2?token=abc&mid=m1"))
        assertTrue(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("wss://zcode.z.ai/api/v1/remote/ws2"))
        assertTrue(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("wss://zcode.z.ai/ws?token=abc&mid=m1"))
        assertTrue(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("wss://zcode.z.ai/ws"))
        assertFalse(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("ws://zcode.z.ai/api/v1/remote/ws2"))
        assertFalse(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("ws://zcode.z.ai/ws"))
        assertFalse(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("wss://evil.example/api/v1/remote/ws2"))
        assertFalse(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("wss://zcode.z.ai/api/v1/remote/other"))
        assertFalse(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("wss://zcode.z.ai/other"))
        assertFalse(RemoteRelayWebSocketPolicy.isAllowedRelayWsUrl("wss://u:p@zcode.z.ai/api/v1/remote/ws2"))

        // RFC 6455 标准示例向量校验
        assertEquals(
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
            RemoteRelayWebSocketFrame.computeAcceptKey("dGhlIHNhbXBsZSBub25jZQ=="),
        )

        // 短帧（<126）、16 位扩展帧（<65536）、64 位扩展帧（>=65536）掩码往返校验
        for (size in listOf(11, 200, 70_000)) {
            val raw = ByteArray(size) { ((it * 17 + 3) and 0xFF).toByte() }
            val encoded = RemoteRelayWebSocketFrame.encodeFrame(
                opcode = RemoteRelayWebSocketFrame.OPCODE_TEXT,
                payload = raw,
                masked = true,
            )
            val decoded = RemoteRelayWebSocketFrame.readFrame(java.io.ByteArrayInputStream(encoded))
            assertTrue(decoded.fin)
            assertEquals(RemoteRelayWebSocketFrame.OPCODE_TEXT, decoded.opcode)
            assertArrayEquals(raw, decoded.payload)
        }
    }
}
