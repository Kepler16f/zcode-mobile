package cn.zcode.mobile

import android.content.Context
import android.os.Build
import android.os.Environment
import java.io.File

/**
 * 应用私有工作区的唯一入口。
 *
 * 之所以要单独拎出来：`zcodeFs`（文件工具）和 `zcodeExec`（Bash 工具）必须落在同一棵树上，
 * 否则 `Write` 写完文件、`Bash` 里 `ls` 看不到，端侧 Agent 的自洽性当场就破。
 * 两条桥各自算各的路径早晚会漂移，所以只允许这一处定义。
 *
 * 用 getDir(MODE_PRIVATE) 而不是外部存储：见 §7 R11（源码不出设备，也不需要任何存储权限）。
 */
object ZcodePaths {

    fun zcodeDir(context: Context): File = File(context.filesDir, "zcode")

    fun workspaceRoot(context: Context): File = File(zcodeDir(context), "workspace").apply { mkdirs() }

    fun databasesRoot(context: Context): File = File(zcodeDir(context), "databases").apply { mkdirs() }

    private fun mapUnderRoot(virtualRoot: String, base: File, file: File): String? {
        fun norm(p: String): String = p.replace('\\', '/').trimEnd('/').ifEmpty { "/" }
        val fileAbs = norm(file.absolutePath)
        val baseAbs = norm(base.absolutePath)
        val fileCanon = runCatching { norm(file.canonicalPath) }.getOrNull()
        val baseCanon = runCatching { norm(base.canonicalPath) }.getOrNull()
        val match = when {
            fileAbs == baseAbs -> ""
            fileAbs.startsWith("$baseAbs/") -> fileAbs.removePrefix("$baseAbs/")
            baseCanon != null && fileCanon == baseCanon -> ""
            baseCanon != null && fileCanon != null && fileCanon.startsWith("$baseCanon/") ->
                fileCanon.removePrefix("$baseCanon/")
            else -> return null
        }
        val cleanRoot = virtualRoot.trimEnd('/')
        return if (match.isEmpty()) virtualRoot else "$cleanRoot/$match"
    }

    /**
     * 将物理 File 映射回与 FsBridge.virtual() 一致的虚拟/外部工作区拼写：
     *  - 应用私有工作区下路径 → `/work/...`（或 `/`）
     *  - 主外部存储（`/storage/emulated/0/...`）→ `/sdcard/...`
     * 这样 ExecBridge 返回的 resolvedCwd 与 core/文件工具的 workspaceRoot 同一口径，不会误触发 cwd reset。
     */
    fun virtualizeResolvedPath(context: Context, file: File): String {
        mapUnderRoot("/", workspaceRoot(context), file)?.let { return it }

        val granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager()
        if (granted) {
            mapUnderRoot("/sdcard", Environment.getExternalStorageDirectory(), file)?.let { return it }
        }
        return file.absolutePath
    }

    /**
     * 0.7.9：共享存储的真实拼写（工作区根 / cwd）判定，FsBridge 与 ExecBridge 共用一条规则。
     * 0.7.4 让文件工具直通 /sdcard、/storage（MANAGE_EXTERNAL_STORAGE 授予后就是它自己），但
     * ExecBridge.workspaceFile 一直把**一切** vfs 路径折进私有盘 —— 工作区根选成 /sdcard/… 时，
     * Bash 的 cwd 落到 workspaceRoot()/sdcard/…（不存在）→ 当场"工作目录不存在"，工具引擎整个
     * Bash 面瘫在入口。两处各自判各自的早晚会漂开（本文件的存在理由），所以规则只在这定义一次。
     *
     * 注意只认**真实拼写**，不认 /ext：/ext 是 0.7.3 的别名前缀，它对应的真路径在这里判不出来
     * （要 externalRootIfGranted），模型文档里已写明"优先真实路径"，/ext 工作区继续维持私有映射。
     */
    fun isExternalStorageSpelling(path: String): Boolean {
        val first = path.trimStart('/').substringBefore('/', "")
        return first == "sdcard" || first == "storage"
    }
}
