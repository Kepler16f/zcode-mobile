package cn.zcode.mobile

internal object UpdateVersion {
    private val version = Regex("""(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:[-_]([A-Za-z0-9][A-Za-z0-9._-]*))?""")
    private val build = Regex(
        """(?:\bversionCode\s*[:=]\s*|Android\s*构建号\s*(?:为|[:：=])\s*)[*\x60]*(\d{1,10})(?![\w.])""",
        RegexOption.IGNORE_CASE,
    )

    // GitHub 标签只有版本名，同名重打需从当前 APK 的发布元数据取得构建号。
    fun buildCode(label: String, notes: String): Long? =
        sequenceOf(label, notes).mapNotNull { text ->
            build.find(text)?.groupValues?.get(1)?.toLongOrNull()?.takeIf { it in 1L..2100000000L }
        }.firstOrNull()

    fun isNewer(latest: String, latestCode: Long?, current: String, currentCode: Long): Boolean {
        val next = version.matchEntire(latest)?.groupValues ?: return false
        val installed = version.matchEntire(current)?.groupValues ?: return false
        // Android 不允许直接覆盖更高构建号，旧发布未附构建号时按版本名判断。
        if (latestCode != null && latestCode < currentCode) return false
        for (i in 1..3) {
            val delta = next[i].toInt() - installed[i].toInt()
            if (delta != 0) return delta > 0
        }
        val suffix = next[4].lowercase()
        val previous = installed[4].lowercase()
        if (suffix.isEmpty() != previous.isEmpty()) return suffix.isEmpty()
        if (suffix != previous) {
            val serial = Regex("""([a-z]+)(\d+)""")
            val a = serial.matchEntire(suffix)
            val b = serial.matchEntire(previous)
            if (a != null && b != null && a.groupValues[1] == b.groupValues[1]) {
                return (a.groupValues[2].toLongOrNull() ?: return false) >
                    (b.groupValues[2].toLongOrNull() ?: return false)
            }
        }
        return latestCode != null && latestCode > currentCode
    }
}
