package cn.zcode.mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature

/**
 * 独立隔离的官方远控容器（方案 A）：
 *  - 承载 https://zcode.z.ai/remote/...（如 /remote/v4?sid=...&mid=...&name=...&app_version=4.0.0）；
 *  - 零本机敏感桥暴露（不注册 zcodeFs / zcodeExec / zcodeSqlite / zcodeCredentials 等任何 JSInterface）；
 *  - 仅在命中官方可信远控 URL 时注入免登凭据脚本；
 *  - 挂载 FileChooser 支持手机相册/文件上传给桌面端；
 *  - 具备安全区/键盘适配、状态栏主题同步、扫码切换设备、以及渲染进程死亡原地自救。
 */
class RemoteControlActivity : Activity() {

    private lateinit var rootLayout: LinearLayout
    private lateinit var topBar: LinearLayout
    private lateinit var titleView: TextView
    private lateinit var loadingBar: ProgressBar
    private lateinit var webViewContainer: LinearLayout
    private lateinit var webView: WebView
    private val fileChooser by lazy { FileChooser(this) }

    private var currentUrl: String = RemoteControlUrlPolicy.DEFAULT_REMOTE_URL
    private var darkTheme: Boolean = true

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        activeActivity = this

        val initialUrl = intent?.getStringExtra(EXTRA_URL)?.trim()
        if (!RemoteControlUrlPolicy.isTrustedRemoteControlUrl(initialUrl)) {
            Toast.makeText(this, "无效的远控地址，已拦截", Toast.LENGTH_SHORT).show()
            finish()
            return
        }
        currentUrl = initialUrl!!
        darkTheme = resolveThemeDark(intent)
        applySystemBars(darkTheme)

        val bgColor = if (darkTheme) UIChromeBridge.DARK else UIChromeBridge.LIGHT
        val barBgColor = if (darkTheme) Color.parseColor("#1D1F24") else Color.parseColor("#F5F6F8")
        val fgColor = if (darkTheme) Color.parseColor("#F3F4F6") else Color.parseColor("#111827")
        val subColor = if (darkTheme) Color.parseColor("#9CA3AF") else Color.parseColor("#4B5563")
        val dividerColor = if (darkTheme) Color.parseColor("#2B2F38") else Color.parseColor("#E5E7EB")

        rootLayout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(bgColor)
        }

        val backBtn = makeActionButton("← 本地", subColor) { finish() }
        titleView = TextView(this).apply {
            text = resolveTitle(intent, currentUrl)
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            gravity = Gravity.CENTER
            setPadding(dp(8), 0, dp(8), 0)
        }
        val scanBtn = makeActionButton("扫码", subColor) {
            runCatching {
                startActivityForResult(Intent(this, QrScanActivity::class.java), REQUEST_CODE_RESCAN)
            }
        }
        val reloadBtn = makeActionButton("刷新", subColor) {
            if (::webView.isInitialized) webView.reload()
        }

        topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(barBgColor)
            setPadding(dp(8), dp(8), dp(8), dp(8))
            addView(backBtn)
            addView(titleView, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            addView(scanBtn)
            addView(reloadBtn)
        }

        val divider = View(this).apply { setBackgroundColor(dividerColor) }
        loadingBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = true
            visibility = View.VISIBLE
        }

        webViewContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(bgColor)
        }
        webView = buildIsolatedWebView(bgColor)
        webViewContainer.addView(
            webView,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.MATCH_PARENT,
            ),
        )

        rootLayout.addView(
            topBar,
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT),
        )
        rootLayout.addView(
            divider,
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(1).coerceAtLeast(1)),
        )
        rootLayout.addView(
            loadingBar,
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(2).coerceAtLeast(2)),
        )
        rootLayout.addView(
            webViewContainer,
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f),
        )
        setContentView(rootLayout)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            installInsetsPadding()
        }

        webView.loadUrl(currentUrl)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val nextUrl = intent.getStringExtra(EXTRA_URL)?.trim()
        if (!RemoteControlUrlPolicy.isTrustedRemoteControlUrl(nextUrl)) return
        currentUrl = nextUrl!!
        titleView.text = resolveTitle(intent, currentUrl)
        if (::webView.isInitialized) {
            webView.loadUrl(currentUrl)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildIsolatedWebView(bgColor: Int): WebView =
        WebView(this).apply {
            setBackgroundColor(bgColor)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            // 允许 <input type="file"> 读取相册/文件 content:// URI 上传到桌面端。
            settings.allowContentAccess = true
            settings.javaScriptCanOpenWindowsAutomatically = false
            settings.setSupportMultipleWindows(false)
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                settings.isAlgorithmicDarkeningAllowed = false
            } else if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
                WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, false)
            }
            setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            webChromeClient = fileChooser
            webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                    loadingBar.visibility = View.VISIBLE
                    injectAuthIfTrusted(view, url)
                }

                override fun onPageFinished(view: WebView, url: String) {
                    loadingBar.visibility = View.GONE
                    injectAuthIfTrusted(view, url)
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val target = request.url?.toString() ?: return true
                    if (!request.isForMainFrame) return false
                    if (RemoteControlUrlPolicy.isAllowedInContainerUrl(target)) {
                        if (RemoteControlUrlPolicy.isTrustedRemoteControlUrl(target)) {
                            currentUrl = target
                            RemoteControlUrlPolicy.extractDeviceTitle(target)?.let { titleView.text = it }
                        }
                        return false
                    }
                    // 非官方外链一律交给系统浏览器，绝不在远控容器中打开。
                    if (request.url.scheme == "https" || request.url.scheme == "http") {
                        runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                    }
                    return true
                }

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    if (view !== webView) return false
                    recoverWebView()
                    return true
                }
            }
        }

    private fun injectAuthIfTrusted(view: WebView, url: String?) {
        val script = pendingAuthScript ?: return
        if (!RemoteControlUrlPolicy.isTrustedRemoteControlUrl(url)) return
        runCatching { view.evaluateJavascript(script, null) }
    }

    private fun recoverWebView() {
        if (!::webView.isInitialized) return
        val stale = webView
        val bgColor = if (darkTheme) UIChromeBridge.DARK else UIChromeBridge.LIGHT
        webViewContainer.removeView(stale)
        stale.destroy()
        webView = buildIsolatedWebView(bgColor)
        webViewContainer.addView(
            webView,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        webView.loadUrl(currentUrl)
    }

    @SuppressLint("NewApi")
    private fun installInsetsPadding() {
        window.setDecorFitsSystemWindows(false)
        rootLayout.setOnApplyWindowInsetsListener { _, insets ->
            val bars = insets.getInsets(
                android.view.WindowInsets.Type.systemBars() or
                    android.view.WindowInsets.Type.displayCutout(),
            )
            val ime = insets.getInsets(android.view.WindowInsets.Type.ime()).bottom
            val bottom = maxOf(bars.bottom, ime)
            topBar.setPadding(dp(8) + bars.left, dp(8) + bars.top, dp(8) + bars.right, dp(8))
            webViewContainer.setPadding(bars.left, 0, bars.right, bottom)
            insets
        }
        rootLayout.requestApplyInsets()
    }

    private fun applySystemBars(dark: Boolean) {
        val barBg = if (dark) Color.parseColor("#1D1F24") else Color.parseColor("#F5F6F8")
        val surface = if (dark) UIChromeBridge.DARK else UIChromeBridge.LIGHT
        window.statusBarColor = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Color.TRANSPARENT else barBg
        window.navigationBarColor = surface
        window.decorView.setBackgroundColor(surface)
        @Suppress("DEPRECATION")
        val flags = window.decorView.systemUiVisibility
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = if (dark) {
            flags and UIChromeBridge.LIGHT_STATUS_BAR.inv()
        } else {
            flags or UIChromeBridge.LIGHT_STATUS_BAR
        }
    }

    private fun resolveThemeDark(intent: Intent?): Boolean {
        if (intent != null && intent.hasExtra(EXTRA_DARK)) {
            return intent.getBooleanExtra(EXTRA_DARK, true)
        }
        return getSharedPreferences("zcode-ui-chrome", Context.MODE_PRIVATE)
            .getBoolean(UIChromeBridge.KEY_DARK, true)
    }

    private fun resolveTitle(intent: Intent?, url: String): String {
        val explicit = intent?.getStringExtra(EXTRA_TITLE)?.trim()
        if (!explicit.isNullOrEmpty()) return explicit
        return RemoteControlUrlPolicy.extractDeviceTitle(url) ?: "远程控制桌面"
    }

    private fun makeActionButton(label: String, textColor: Int, onClick: () -> Unit): TextView =
        TextView(this).apply {
            text = label
            setTextColor(textColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            isClickable = true
            isFocusable = true
            setOnClickListener { onClick() }
        }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (fileChooser.handleResult(requestCode, resultCode, data)) return
        if (requestCode == REQUEST_CODE_RESCAN && resultCode == RESULT_OK) {
            val scanned = data?.getStringExtra(QrScanActivity.EXTRA_SCANNED_URL)?.trim()
            if (RemoteControlUrlPolicy.isTrustedRemoteControlUrl(scanned)) {
                currentUrl = scanned!!
                titleView.text = RemoteControlUrlPolicy.extractDeviceTitle(currentUrl) ?: "远程控制桌面"
                if (::webView.isInitialized) webView.loadUrl(currentUrl)
            }
        }
    }

    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
            return
        }
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }

    override fun onDestroy() {
        if (activeActivity === this) {
            activeActivity = null
        }
        pendingAuthScript = null
        if (::webView.isInitialized) {
            runCatching {
                (webView.parent as? ViewGroup)?.removeView(webView)
                webView.stopLoading()
                webView.destroy()
            }
        }
        super.onDestroy()
    }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()

    companion object {
        const val EXTRA_URL = "remote_url"
        const val EXTRA_TITLE = "remote_title"
        const val EXTRA_DARK = "remote_dark"
        private const val REQUEST_CODE_RESCAN = 42_720

        @Volatile
        var activeActivity: RemoteControlActivity? = null

        /** 仅驻留内存的官方免登注入脚本；不经 Intent 传递，关闭页面即清除。 */
        @Volatile
        var pendingAuthScript: String? = null
    }
}
