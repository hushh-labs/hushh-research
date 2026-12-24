package com.hussh.app.plugins.HushhStream

import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.hussh.app.plugins.shared.BackendUrl
import com.hussh.app.plugins.shared.HushhSharedHttpClient
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * HushhStream: a generic streaming HTTP transport for the WebView.
 *
 * The app routes native calls through CapacitorHttp, which returns whole
 * bodies, so a server-sent event stream reaches the page only when it has
 * ended. This plugin performs the request with a shared HTTP/2 OkHttp pool on
 * a bounded worker executor and forwards the raw response bytes as they arrive
 * (`hushhStreamEvent`, `type: "chunk"`, base64), then strictly one `end` event.
 * Bytes only: no SSE parsing, no JSON, no retry; multi-byte UTF-8 sequences
 * split across TCP frames reassemble byte-exact on the JS streaming decoder.
 * Several streams may run at once, each addressed by the caller's `streamId`.
 */
@CapacitorPlugin(name = "HushhStream")
class HushhStreamPlugin : Plugin() {

    private val TAG = "HushhStreamPlugin"

    companion object {
        private const val EVENT_NAME = "hushhStreamEvent"
        private const val CHUNK_BYTES = 8 * 1024
    }

    private class StreamState(val streamId: String) {
        @Volatile var call: Call? = null
        @Volatile var cancelled = false
        val settledOpen = AtomicBoolean(false)
        val ended = AtomicBoolean(false)
    }

    private val streams = ConcurrentHashMap<String, StreamState>()
    private val destroyed = AtomicBoolean(false)

    private val httpClient: OkHttpClient = HushhSharedHttpClient.streamClient(readTimeoutSeconds = 180)

    private fun runOnUiThreadSafe(action: () -> Unit) {
        if (destroyed.get()) return
        val host = activity ?: return
        if (host.isDestroyed) return
        host.runOnUiThread {
            if (!destroyed.get() && !host.isDestroyed) {
                action()
            }
        }
    }

    private fun emit(payload: JSObject) {
        if (destroyed.get()) return
        runOnUiThreadSafe { notifyListeners(EVENT_NAME, payload) }
    }

    private fun emitEndOnce(state: StreamState, error: String?, code: String?) {
        if (!state.ended.compareAndSet(false, true)) return
        val payload = JSObject().put("streamId", state.streamId).put("type", "end")
        if (error != null) payload.put("error", error)
        if (code != null) payload.put("code", code)
        emit(payload)
    }

    override fun handleOnDestroy() {
        destroyed.set(true)
        val snapshot = ArrayList(streams.values)
        streams.clear()
        for (state in snapshot) {
            state.cancelled = true
            state.call?.cancel()
        }
        super.handleOnDestroy()
    }

    @PluginMethod
    fun open(call: PluginCall) {
        if (destroyed.get()) {
            call.reject("Stream plugin is destroyed", "CANCELLED")
            return
        }
        val streamId = call.getString("streamId")?.trim().orEmpty()
        if (streamId.isEmpty()) {
            call.reject("Missing streamId")
            return
        }
        val path = call.getString("path").orEmpty()
        if (path.isEmpty()) {
            call.reject("Missing path")
            return
        }

        val url = if (path.startsWith("http://", true) || path.startsWith("https://", true)) {
            path
        } else {
            val backendUrl = BackendUrl.resolve(bridge, call, "HushhStream")
            if (backendUrl.isEmpty()) {
                call.reject("Backend URL is not configured", "HUSHH_STREAM_NO_BACKEND")
                return
            }
            backendUrl + (if (path.startsWith("/")) path else "/$path")
        }

        val method = (call.getString("method") ?: "GET").uppercase()
        val request = try {
            val builder = Request.Builder().url(url)
            var contentType = "application/json"
            var hasCacheControl = false
            var hasAcceptEncoding = false
            call.getObject("headers")?.let { headers ->
                val keys = headers.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    val value = headers.optString(key, "")
                    if (value.isNotEmpty()) {
                        builder.addHeader(key, value)
                        if (key.equals("Content-Type", ignoreCase = true)) contentType = value
                        if (key.equals("Cache-Control", ignoreCase = true)) hasCacheControl = true
                        if (key.equals("Accept-Encoding", ignoreCase = true)) hasAcceptEncoding = true
                    }
                }
            }
            if (!hasCacheControl) {
                builder.addHeader("Cache-Control", "no-cache")
            }
            if (!hasAcceptEncoding) {
                // Avoid gzip buffering on long-lived SSE streams so chunks flush immediately.
                builder.addHeader("Accept-Encoding", "identity")
            }
            val body = call.getString("body")
            if (method == "GET") {
                builder.get()
            } else {
                builder.method(method, (body ?: "").toRequestBody(contentType.toMediaType()))
            }
            builder.build()
        } catch (e: IllegalArgumentException) {
            call.reject(e.message ?: "Invalid stream request", "HUSHH_STREAM_INVALID_REQUEST")
            return
        }

        val state = StreamState(streamId)
        val httpCall = httpClient.newCall(request)
        state.call = httpCall
        if (streams.putIfAbsent(streamId, state) != null) {
            call.reject("A stream with this id is already open", "HUSHH_STREAM_BUSY")
            return
        }

        try {
            HushhSharedHttpClient.streamExecutor.execute {
                try {
                    httpCall.execute().use { response ->
                        val headers = JSObject()
                        for (name in response.headers.names()) {
                            headers.put(name.lowercase(), response.headers.values(name).joinToString(", "))
                        }
                        val opened = JSObject().put("status", response.code).put("headers", headers)
                        if (state.settledOpen.compareAndSet(false, true)) {
                            runOnUiThreadSafe { call.resolve(opened) }
                        }

                        val stream = response.body?.byteStream()
                        if (stream != null) {
                            val buffer = ByteArray(CHUNK_BYTES)
                            while (!state.cancelled && !destroyed.get()) {
                                val read = stream.read(buffer)
                                if (read < 0) break
                                if (read == 0) continue
                                val encoded = Base64.encodeToString(buffer, 0, read, Base64.NO_WRAP)
                                emit(
                                    JSObject()
                                        .put("streamId", streamId)
                                        .put("type", "chunk")
                                        .put("base64", encoded)
                                )
                            }
                        }
                    }
                    if (state.cancelled || destroyed.get()) {
                        emitEndOnce(state, "Cancelled", "CANCELLED")
                    } else {
                        emitEndOnce(state, null, null)
                    }
                } catch (e: IOException) {
                    val code = when {
                        state.cancelled || destroyed.get() || httpCall.isCanceled() -> "CANCELLED"
                        e is SocketTimeoutException -> "TIMEOUT"
                        else -> "NETWORK"
                    }
                    val message = if (code == "CANCELLED") "Cancelled" else (e.message ?: "Stream request failed")
                    if (state.settledOpen.compareAndSet(false, true)) {
                        runOnUiThreadSafe { call.reject(message, code) }
                    }
                    emitEndOnce(state, message, code)
                } catch (e: Exception) {
                    android.util.Log.e(TAG, "open error: ${e.javaClass.simpleName}")
                    val message = e.message ?: "Stream request failed"
                    if (state.settledOpen.compareAndSet(false, true)) {
                        runOnUiThreadSafe { call.reject(message, "NETWORK") }
                    }
                    emitEndOnce(state, message, "NETWORK")
                } finally {
                    streams.remove(streamId, state)
                }
            }
        } catch (_: RejectedExecutionException) {
            state.cancelled = true
            streams.remove(streamId, state)
            call.reject("Too many concurrent streams are open", "HUSHH_STREAM_BUSY")
        }
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        val streamId = call.getString("streamId").orEmpty()
        val state = streams[streamId]
        if (state == null) {
            call.resolve(JSObject().put("cancelled", false))
            return
        }
        state.cancelled = true
        state.call?.cancel()
        call.resolve(JSObject().put("cancelled", true))
    }
}
