package cn.zcode.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.CaptureRequest
import android.media.Image
import android.media.ImageReader
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.provider.Settings
import android.util.Size
import android.util.TypedValue
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 轻量内置二维码扫描页（Camera2 + ZXing core，零 GMS / 零 appcompat 依赖）。
 *
 * 支持：
 *  1. 后置摄像头连续自动对焦实时扫描桌面端「移动端远程控制」二维码；
 *  2. 闪光灯开关；
 *  3. 「从相册选图」离线识别二维码截图（即使未授相机权限也可使用）；
 *  4. 仅接受通过 [RemoteControlUrlPolicy.isTrustedRemoteControlUrl] 校验的官方远控链接。
 */
class QrScanActivity : Activity() {

    private lateinit var textureView: TextureView
    private lateinit var statusView: TextView
    private lateinit var torchBtn: TextView
    private lateinit var permissionPanel: LinearLayout

    private var cameraThread: HandlerThread? = null
    private var cameraHandler: Handler? = null
    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null
    private var previewRequestBuilder: CaptureRequest.Builder? = null
    private var activeCameraId: String? = null
    private var torchEnabled = false
    private var hasFlash = false

    private val delivered = AtomicBoolean(false)
    private val decoding = AtomicBoolean(false)
    @Volatile
    private var lastDecodeAtMs = 0L
    @Volatile
    private var invalidHintUntilMs = 0L

    private val qrReader = MultiFormatReader().apply {
        setHints(
            mapOf(
                DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                DecodeHintType.TRY_HARDER to true,
                DecodeHintType.CHARACTER_SET to "UTF-8",
            ),
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK
        window.decorView.setBackgroundColor(Color.BLACK)

        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }

        textureView = TextureView(this)
        root.addView(
            textureView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )

        root.addView(
            ScanOverlayView(this),
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(40), dp(12), dp(12))
        }
        val closeBtn = makePillButton("← 返回") {
            setResult(RESULT_CANCELED)
            finish()
        }
        val title = TextView(this).apply {
            text = "扫描桌面远控二维码"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            gravity = Gravity.CENTER
        }
        val galleryBtn = makePillButton("相册") { pickQrFromGallery() }

        topBar.addView(closeBtn)
        topBar.addView(title, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        topBar.addView(galleryBtn)
        root.addView(
            topBar,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP,
            ),
        )

        val bottomBar = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(20), dp(16), dp(20), dp(42))
        }
        statusView = TextView(this).apply {
            text = "请对准桌面端 ZCode「移动端远程控制」中的二维码"
            setTextColor(Color.parseColor("#E5E7EB"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            gravity = Gravity.CENTER
        }
        torchBtn = makePillButton("手电筒：关") { toggleTorch() }.apply {
            visibility = View.GONE
        }
        bottomBar.addView(statusView)
        bottomBar.addView(
            torchBtn,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(14) },
        )
        root.addView(
            bottomBar,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM,
            ),
        )

        permissionPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#E6111318"))
            setPadding(dp(28), dp(28), dp(28), dp(28))
            visibility = View.GONE

            val hint = TextView(this@QrScanActivity).apply {
                text = "需要相机权限才能扫描桌面二维码。\n你也可以直接点击「从相册选图」识别二维码截图。"
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                gravity = Gravity.CENTER
            }
            val grantBtn = makePillButton("授予相机权限") {
                if (ActivityCompat.shouldShowRequestPermissionRationale(this@QrScanActivity, Manifest.permission.CAMERA)) {
                    ActivityCompat.requestPermissions(this@QrScanActivity, arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA_PERMISSION)
                } else {
                    val settingsIntent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                        data = Uri.fromParts("package", packageName, null)
                    }
                    runCatching { startActivity(settingsIntent) }
                }
            }
            val altGalleryBtn = makePillButton("从相册选图识别") { pickQrFromGallery() }

            addView(hint)
            addView(
                grantBtn,
                LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { topMargin = dp(18) },
            )
            addView(
                altGalleryBtn,
                LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { topMargin = dp(10) },
            )
        }
        root.addView(
            permissionPanel,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )

        setContentView(root)
    }

    override fun onResume() {
        super.onResume()
        startCameraThread()
        if (hasCameraPermission()) {
            permissionPanel.visibility = View.GONE
            startPreviewWhenReady()
        } else {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA_PERMISSION)
        }
    }

    override fun onPause() {
        closeCamera()
        stopCameraThread()
        super.onPause()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_CAMERA_PERMISSION) return
        if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            permissionPanel.visibility = View.GONE
            startPreviewWhenReady()
        } else {
            permissionPanel.visibility = View.VISIBLE
        }
    }

    private fun hasCameraPermission(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

    private fun startCameraThread() {
        if (cameraThread != null) return
        val thread = HandlerThread("zcode-qr-camera").also { it.start() }
        cameraThread = thread
        cameraHandler = Handler(thread.looper)
    }

    private fun stopCameraThread() {
        cameraThread?.quitSafely()
        runCatching { cameraThread?.join(500) }
        cameraThread = null
        cameraHandler = null
    }

    private fun startPreviewWhenReady() {
        if (textureView.isAvailable) {
            openCamera()
        } else {
            textureView.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
                    openCamera()
                }
                override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {}
                override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean = true
                override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun openCamera() {
        if (!hasCameraPermission() || cameraDevice != null) return
        val manager = getSystemService(Context.CAMERA_SERVICE) as? CameraManager ?: return
        val cameraId = selectBackCamera(manager) ?: run {
            showStatus("未找到可用的后置摄像头，请点击右上角「相册」识别二维码")
            return
        }
        activeCameraId = cameraId
        val chars = manager.getCameraCharacteristics(cameraId)
        hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
        runOnUiThread {
            torchBtn.visibility = if (hasFlash) View.VISIBLE else View.GONE
        }

        val map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
        val previewSize = chooseSize(map?.getOutputSizes(SurfaceTexture::class.java), 1280, 720)
        val analyzeSize = chooseSize(map?.getOutputSizes(ImageFormat.YUV_420_888), 960, 720)

        imageReader?.close()
        imageReader = ImageReader.newInstance(analyzeSize.width, analyzeSize.height, ImageFormat.YUV_420_888, 2).apply {
            setOnImageAvailableListener({ reader ->
                val image = reader.acquireLatestImage() ?: return@setOnImageAvailableListener
                processCameraFrame(image)
            }, cameraHandler)
        }

        runCatching {
            manager.openCamera(
                cameraId,
                object : CameraDevice.StateCallback() {
                    override fun onOpened(camera: CameraDevice) {
                        cameraDevice = camera
                        createCaptureSession(camera, previewSize)
                    }

                    override fun onDisconnected(camera: CameraDevice) {
                        camera.close()
                        if (cameraDevice === camera) cameraDevice = null
                    }

                    override fun onError(camera: CameraDevice, error: Int) {
                        camera.close()
                        if (cameraDevice === camera) cameraDevice = null
                        showStatus("相机打开失败（code=$error），可点击右上角「相册」选图识别")
                    }
                },
                cameraHandler,
            )
        }.onFailure { err ->
            showStatus("相机初始化失败：${err.message ?: err.javaClass.simpleName}")
        }
    }

    private fun createCaptureSession(camera: CameraDevice, previewSize: Size) {
        val surfaceTexture = textureView.surfaceTexture ?: return
        surfaceTexture.setDefaultBufferSize(previewSize.width, previewSize.height)
        val previewSurface = Surface(surfaceTexture)
        val readerSurface = imageReader?.surface ?: return

        runCatching {
            val builder = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(previewSurface)
                addTarget(readerSurface)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                if (torchEnabled && hasFlash) {
                    set(CaptureRequest.FLASH_MODE, CameraMetadata.FLASH_MODE_TORCH)
                }
            }
            previewRequestBuilder = builder

            @Suppress("DEPRECATION")
            camera.createCaptureSession(
                listOf(previewSurface, readerSurface),
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {
                        if (cameraDevice == null) {
                            session.close()
                            return
                        }
                        captureSession = session
                        runCatching {
                            session.setRepeatingRequest(builder.build(), null, cameraHandler)
                        }
                    }

                    override fun onConfigureFailed(session: CameraCaptureSession) {
                        showStatus("相机预览配置失败，可点击右上角「相册」选图识别")
                    }
                },
                cameraHandler,
            )
        }
    }

    private fun toggleTorch() {
        val session = captureSession ?: return
        val builder = previewRequestBuilder ?: return
        if (!hasFlash) return
        torchEnabled = !torchEnabled
        builder.set(
            CaptureRequest.FLASH_MODE,
            if (torchEnabled) CameraMetadata.FLASH_MODE_TORCH else CameraMetadata.FLASH_MODE_OFF,
        )
        runCatching { session.setRepeatingRequest(builder.build(), null, cameraHandler) }
        torchBtn.text = if (torchEnabled) "手电筒：开" else "手电筒：关"
    }

    private fun processCameraFrame(image: Image) {
        try {
            if (delivered.get()) return
            val now = System.currentTimeMillis()
            if (now - lastDecodeAtMs < DECODE_INTERVAL_MS) return
            if (!decoding.compareAndSet(false, true)) return
            lastDecodeAtMs = now
            try {
                val plane = image.planes[0]
                val buffer = plane.buffer
                val rowStride = plane.rowStride
                val width = image.width
                val height = image.height
                val yData = ByteArray(width * height)
                if (rowStride == width) {
                    buffer.get(yData, 0, yData.size)
                } else {
                    val rowBuf = ByteArray(rowStride)
                    for (row in 0 until height) {
                        val remaining = buffer.remaining()
                        val toRead = minOf(rowStride, remaining)
                        if (toRead <= 0) break
                        buffer.get(rowBuf, 0, toRead)
                        System.arraycopy(rowBuf, 0, yData, row * width, minOf(width, toRead))
                    }
                }
                val source = PlanarYUVLuminanceSource(yData, width, height, 0, 0, width, height, false)
                val decoded = decodeLuminance(source)
                if (decoded != null) {
                    handleDecodedText(decoded)
                }
            } finally {
                decoding.set(false)
            }
        } catch (_: Exception) {
            // 单帧解码异常忽略，继续下一帧
        } finally {
            image.close()
        }
    }

    private fun decodeLuminance(source: LuminanceSource): String? {
        try {
            return qrReader.decodeWithState(BinaryBitmap(HybridBinarizer(source)))?.text
        } catch (_: Exception) {
            // 深色屏或反光二维码回退到 GlobalHistogramBinarizer
        } finally {
            qrReader.reset()
        }
        return try {
            qrReader.decodeWithState(BinaryBitmap(GlobalHistogramBinarizer(source)))?.text
        } catch (_: Exception) {
            null
        } finally {
            qrReader.reset()
        }
    }

    private fun handleDecodedText(raw: String) {
        val text = raw.trim()
        if (RemoteControlUrlPolicy.isTrustedRemoteControlUrl(text)) {
            if (!delivered.compareAndSet(false, true)) return
            runOnUiThread {
                setResult(RESULT_OK, Intent().putExtra(EXTRA_SCANNED_URL, text))
                finish()
            }
            return
        }
        val now = System.currentTimeMillis()
        if (now >= invalidHintUntilMs) {
            invalidHintUntilMs = now + 2_000L
            showStatus("未识别到 ZCode 官方远控二维码，请扫描桌面端「移动端远程控制」二维码")
        }
    }

    private fun pickQrFromGallery() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "image/*"
        }
        runCatching {
            startActivityForResult(Intent.createChooser(intent, "选择包含二维码的图片"), REQUEST_PICK_GALLERY)
        }.onFailure {
            showStatus("无法打开系统相册")
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_PICK_GALLERY || resultCode != RESULT_OK) return
        val uri = data?.data ?: return
        val decoded = decodeBitmapFromUri(uri)
        if (decoded == null) {
            showStatus("图片中未识别到二维码，请换一张清晰的二维码截图")
            return
        }
        if (RemoteControlUrlPolicy.isTrustedRemoteControlUrl(decoded)) {
            if (delivered.compareAndSet(false, true)) {
                setResult(RESULT_OK, Intent().putExtra(EXTRA_SCANNED_URL, decoded.trim()))
                finish()
            }
        } else {
            showStatus("图片中的二维码不是 ZCode 官方远控链接")
        }
    }

    private fun decodeBitmapFromUri(uri: Uri): String? {
        return runCatching {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
            val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
            var sample = 1
            while (maxDim / sample > 1280) sample *= 2
            val opts = BitmapFactory.Options().apply { inSampleSize = sample }
            val bitmap = contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
                ?: return null
            try {
                val w = bitmap.width
                val h = bitmap.height
                val pixels = IntArray(w * h)
                bitmap.getPixels(pixels, 0, w, 0, 0, w, h)
                decodeLuminance(RGBLuminanceSource(w, h, pixels))
            } finally {
                bitmap.recycle()
            }
        }.getOrNull()
    }

    private fun selectBackCamera(manager: CameraManager): String? {
        for (id in manager.cameraIdList) {
            val facing = manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING)
            if (facing == CameraCharacteristics.LENS_FACING_BACK) return id
        }
        return manager.cameraIdList.firstOrNull()
    }

    private fun chooseSize(choices: Array<Size>?, targetW: Int, targetH: Int): Size {
        if (choices.isNullOrEmpty()) return Size(targetW, targetH)
        val targetArea = targetW * targetH
        return choices.minByOrNull { size ->
            kotlin.math.abs(size.width * size.height - targetArea)
        } ?: choices[0]
    }

    private fun closeCamera() {
        runCatching { captureSession?.close() }
        captureSession = null
        runCatching { cameraDevice?.close() }
        cameraDevice = null
        runCatching { imageReader?.close() }
        imageReader = null
        previewRequestBuilder = null
        torchEnabled = false
    }

    private fun showStatus(message: String) {
        runOnUiThread { statusView.text = message }
    }

    private fun makePillButton(label: String, onClick: () -> Unit): TextView =
        TextView(this).apply {
            text = label
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setBackgroundColor(Color.parseColor("#66000000"))
            setPadding(dp(14), dp(8), dp(14), dp(8))
            isClickable = true
            isFocusable = true
            setOnClickListener { onClick() }
        }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()

    /** 半透明遮罩 + 居中扫码框 + 四角高亮。 */
    private class ScanOverlayView(context: Context) : View(context) {
        private val scrimPaint = Paint().apply { color = Color.parseColor("#88000000") }
        private val clearPaint = Paint().apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.CLEAR) }
        private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#55FFFFFF")
            style = Paint.Style.STROKE
            strokeWidth = context.resources.displayMetrics.density * 1.5f
        }
        private val cornerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#4ADE80")
            style = Paint.Style.STROKE
            strokeWidth = context.resources.displayMetrics.density * 3f
            strokeCap = Paint.Cap.ROUND
        }

        init {
            setLayerType(LAYER_TYPE_SOFTWARE, null)
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            val box = minOf(w, h) * 0.64f
            val left = (w - box) / 2f
            val top = (h - box) / 2f - h * 0.04f
            val right = left + box
            val bottom = top + box
            val rect = RectF(left, top, right, bottom)
            val radius = resources.displayMetrics.density * 14f
            val cornerLen = resources.displayMetrics.density * 22f

            canvas.drawRect(0f, 0f, w, h, scrimPaint)
            canvas.drawRoundRect(rect, radius, radius, clearPaint)
            canvas.drawRoundRect(rect, radius, radius, borderPaint)

            // 四角标线
            canvas.drawLine(left, top + cornerLen, left, top, cornerPaint)
            canvas.drawLine(left, top, left + cornerLen, top, cornerPaint)
            canvas.drawLine(right - cornerLen, top, right, top, cornerPaint)
            canvas.drawLine(right, top, right, top + cornerLen, cornerPaint)
            canvas.drawLine(left, bottom - cornerLen, left, bottom, cornerPaint)
            canvas.drawLine(left, bottom, left + cornerLen, bottom, cornerPaint)
            canvas.drawLine(right - cornerLen, bottom, right, bottom, cornerPaint)
            canvas.drawLine(right, bottom, right, bottom - cornerLen, cornerPaint)
        }
    }

    companion object {
        const val EXTRA_SCANNED_URL = "scanned_url"
        const val EXTRA_ERROR = "scan_error"
        private const val REQUEST_CAMERA_PERMISSION = 42_721
        private const val REQUEST_PICK_GALLERY = 42_722
        private const val DECODE_INTERVAL_MS = 160L
    }
}
