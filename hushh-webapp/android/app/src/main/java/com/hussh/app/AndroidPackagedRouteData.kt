package com.hussh.app

internal object AndroidPackagedRouteData {
    const val mimeType = "text/x-component"
    val responseHeaders = mapOf(
        "Cache-Control" to "no-store",
        "Vary" to "RSC, Next-Router-State-Tree",
    )

    private val routePath = Regex("^/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+/?$")

    fun assetPath(
        encodedPath: String?,
        method: String,
        isMainFrame: Boolean,
        headers: Map<String, String>,
    ): String? {
        if (method != "GET" || isMainFrame || encodedPath == null) return null
        if (headers.none { (name, value) -> name.equals("RSC", ignoreCase = true) && value == "1" }) return null
        if (headers.keys.none { it.equals("Next-Router-State-Tree", ignoreCase = true) }) return null
        if (headers.keys.any {
                it.equals("Next-Router-Segment-Prefetch", ignoreCase = true) ||
                    it.equals("Next-Router-Prefetch", ignoreCase = true)
            }) return null

        if (encodedPath == "/") return "public/index.txt"
        if (!routePath.matches(encodedPath)) return null

        // Next's full prefetch requests the route URL, but Capacitor serves the app shell
        // for extensionless URLs. The static export puts that route's Flight data here.
        return "public${encodedPath.trimEnd('/')}/index.txt"
    }
}
