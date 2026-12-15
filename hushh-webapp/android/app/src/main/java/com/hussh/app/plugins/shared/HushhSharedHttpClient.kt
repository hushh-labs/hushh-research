package com.hussh.app.plugins.shared

import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.Protocol
import java.util.concurrent.ExecutorService
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Shared OkHttp HTTP/2 connection pool and bounded streaming executor for native Android plugins.
 *
 * Deriving per-plugin clients via [streamClient] guarantees OkHttp reuses the same
 * [ConnectionPool] and [Dispatcher] across [com.hussh.app.plugins.Kai.KaiPlugin] and
 * [com.hussh.app.plugins.HushhStream.HushhStreamPlugin], avoiding redundant cold TLS handshakes
 * while multiplexing SSE streams cleanly over HTTP/2.
 */
object HushhSharedHttpClient {
    private val sharedConnectionPool = ConnectionPool(8, 5, TimeUnit.MINUTES)

    private val sharedDispatcher: Dispatcher = Dispatcher().apply {
        maxRequests = 32
        maxRequestsPerHost = 8
    }

    private val baseClient: OkHttpClient = OkHttpClient.Builder()
        .connectionPool(sharedConnectionPool)
        .dispatcher(sharedDispatcher)
        .protocols(listOf(Protocol.HTTP_2, Protocol.HTTP_1_1))
        .retryOnConnectionFailure(true)
        .pingInterval(30, TimeUnit.SECONDS)
        .connectTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .readTimeout(180, TimeUnit.SECONDS)
        // Streaming responses can legitimately run longer than a fixed wall-clock budget.
        .callTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private val streamThreadIndex = AtomicInteger(1)

    val streamExecutor: ExecutorService = ThreadPoolExecutor(
        2,
        12,
        60L,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(64),
        ThreadFactory { runnable ->
            Thread(runnable, "hushh-stream-${streamThreadIndex.getAndIncrement()}").apply {
                isDaemon = true
            }
        },
        ThreadPoolExecutor.CallerRunsPolicy(),
    ).apply {
        allowCoreThreadTimeOut(true)
    }

    /**
     * Build a lightweight OkHttpClient view sharing the process-wide HTTP/2 connection pool
     * and dispatcher with a custom read timeout.
     */
    fun streamClient(readTimeoutSeconds: Long): OkHttpClient {
        return baseClient.newBuilder()
            .readTimeout(readTimeoutSeconds, TimeUnit.SECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .build()
    }
}
