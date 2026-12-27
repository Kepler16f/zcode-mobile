package cn.zcode.mobile

import org.junit.Assert.*
import org.junit.Test

class UpdateVersionTest {
    @Test fun sameVersionRequiresNewerBuild() {
        assertTrue(UpdateVersion.isNewer("1.0.0", 1000001, "1.0.0", 1000000))
        assertFalse(UpdateVersion.isNewer("1.0.0", null, "1.0.0", 1000000))
        assertFalse(UpdateVersion.isNewer("1.0.0", 1000001, "1.0.0", 1000001))
        assertFalse(UpdateVersion.isNewer("1.0.1", 1000000, "1.0.0", 1000001))
        assertFalse(UpdateVersion.isNewer("0.9.9", 1000002, "1.0.0", 1000001))
    }

    @Test fun stableAndDevelopmentBuilds() {
        assertTrue(UpdateVersion.isNewer("1.0.0", null, "1.0.0_dev6", 1000000))
        assertFalse(UpdateVersion.isNewer("1.0.0_dev7", 1000002, "1.0.0", 1000001))
        assertTrue(UpdateVersion.isNewer("1.0.0_dev10", null, "1.0.0_dev6", 1000000))
        assertTrue(UpdateVersion.isNewer("1.10.0", null, "1.9.9", 1000000))
        assertFalse(UpdateVersion.isNewer("bad", 1000002, "1.0.0", 1000001))
    }

    @Test fun readOnlyExplicitBuildMetadata() {
        assertEquals(1000001L, UpdateVersion.buildCode("", "Android 构建号为 **1000001**。"))
        assertEquals(1000002L, UpdateVersion.buildCode("versionCode=1000002", "Android 构建号为 **1000001**。"))
        assertNull(UpdateVersion.buildCode("", "version 1.0.0, 29858798 bytes"))
        assertNull(UpdateVersion.buildCode("versionCode=99999999999", ""))
    }
}
