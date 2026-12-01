package com.hussh.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AndroidPackagedRouteDataTest {
    private val fullRoute = mapOf("rSc" to "1", "next-router-state-tree" to "[]")

    @Test
    fun mapsCanonicalFullPrefetchToItsOwnExport() {
        assertEquals("public/one/pkm/index.txt", resolve("/one/pkm/"))
        assertEquals("public/one/wallet/index.txt", resolve("/one/wallet"))
        assertEquals("public/index.txt", resolve("/"))
    }

    @Test
    fun leavesDocumentProbesAndSegmentRequestsToCapacitor() {
        assertNull(AndroidPackagedRouteData.assetPath("/one/pkm/", "HEAD", false, fullRoute))
        assertNull(AndroidPackagedRouteData.assetPath("/one/pkm/", "GET", true, fullRoute))
        assertNull(AndroidPackagedRouteData.assetPath("/one/pkm/", "GET", false, emptyMap()))
        assertNull(AndroidPackagedRouteData.assetPath("/one/pkm/", "GET", false, mapOf("RSC" to "1")))
        assertNull(AndroidPackagedRouteData.assetPath(
            "/one/pkm/", "GET", false, fullRoute + ("Next-Router-Segment-Prefetch" to "/_tree")
        ))
        assertNull(AndroidPackagedRouteData.assetPath(
            "/one/pkm/", "GET", false, fullRoute + ("Next-Router-Prefetch" to "1")
        ))
        assertNull(resolve("/one/pkm/__next._tree.txt"))
    }

    @Test
    fun onlyAcceptsCanonicalEncodedPaths() {
        for (path in listOf(null, "//one/pkm", "/one/../wallet", "/one/%2e%2e/wallet", "/one%2fpkg")) {
            assertNull(resolve(path))
        }
    }

    private fun resolve(path: String?): String? =
        AndroidPackagedRouteData.assetPath(path, "GET", false, fullRoute)
}
