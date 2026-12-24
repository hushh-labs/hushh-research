package com.hussh.app.plugins.Kai

import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import com.hussh.app.plugins.shared.BackendUrl
import com.hussh.app.plugins.shared.HushhSharedHttpClient
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.InputStreamReader
import java.net.URLEncoder
import java.nio.charset.CodingErrorAction
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Kai Plugin - Android Implementation
 * 
 * Native plugin for Agent Kai stock analysis.
 * Makes HTTP calls to backend from native code.
 *
 * Authentication:
 * - All consent-gated operations use VAULT_OWNER token
 * - Token proves both identity (user_id) and consent (vault unlocked)
 * - Firebase is only used for bootstrap (issuing VAULT_OWNER token)
 */

@CapacitorPlugin(name = "Kai")
class KaiPlugin : Plugin() {
    
    private val TAG = "KaiPlugin"
    private val destroyed = AtomicBoolean(false)
    private val kaiStreamLock = Any()
    @Volatile private var activeKaiStreamCall: Call? = null
    @Volatile private var kaiStreamCancelled = false
    private val portfolioStreamLock = Any()
    private val activePortfolioStreamCalls = LinkedHashSet<Call>()

    companion object {
        private const val MAX_STREAM_ERROR_BODY_BYTES = 16 * 1024
        private const val PORTFOLIO_STREAM_EVENT = "portfolioStreamEvent"
        private const val KAI_STREAM_EVENT = "kaiStreamEvent"
        private val STREAM_LIFECYCLE_STATUSES = mapOf(
            "AUTH_ACCOUNT_NOT_FOUND" to 401,
            "AUTH_ACCOUNT_DELETION_IN_PROGRESS" to 423,
            "AUTH_ACCOUNT_STATUS_UNAVAILABLE" to 503,
        )
    }

    // Shared HTTP/2 OkHttp pool with explicit 180s Kai read timeout (zero cold TLS handshakes)
    private val httpClient: OkHttpClient = HushhSharedHttpClient.streamClient(readTimeoutSeconds = 180)

    private fun runOnUiThreadSafe(action: () -> Unit) {
        if (destroyed.get()) return
        val host = activity
        if (host == null) {
            if (!destroyed.get()) {
                action()
            }
            return
        }
        if (host.isDestroyed) return
        host.runOnUiThread {
            if (!destroyed.get() && !host.isDestroyed) {
                action()
            }
        }
    }

    override fun handleOnDestroy() {
        destroyed.set(true)
        val kaiCall = synchronized(kaiStreamLock) {
            kaiStreamCancelled = true
            activeKaiStreamCall.also { activeKaiStreamCall = null }
        }
        kaiCall?.cancel()
        val portfolioCalls = synchronized(portfolioStreamLock) {
            val copy = ArrayList(activePortfolioStreamCalls)
            activePortfolioStreamCalls.clear()
            copy
        }
        for (streamCall in portfolioCalls) {
            streamCall.cancel()
        }
        super.handleOnDestroy()
    }

    private fun getBackendUrl(call: PluginCall? = null): String {
        return BackendUrl.resolve(bridge, call, "Kai")
    }

    private fun beginKaiStream(request: Request, pluginCall: PluginCall): Call? {
        if (destroyed.get()) {
            pluginCall.reject("Cancelled", "CANCELLED")
            return null
        }
        synchronized(kaiStreamLock) {
            if (activeKaiStreamCall != null) {
                pluginCall.reject("KAI_STREAM_BUSY")
                return null
            }
            kaiStreamCancelled = false
            return httpClient.newCall(request).also { activeKaiStreamCall = it }
        }
    }

    private fun finishKaiStream(nativeCall: Call) {
        synchronized(kaiStreamLock) {
            if (activeKaiStreamCall === nativeCall) {
                activeKaiStreamCall = null
            }
        }
    }

    private fun beginPortfolioStream(request: Request, pluginCall: PluginCall): Call? {
        if (destroyed.get()) {
            pluginCall.reject("Cancelled", "CANCELLED")
            return null
        }
        val nativeCall = httpClient.newCall(request)
        synchronized(portfolioStreamLock) {
            activePortfolioStreamCalls.add(nativeCall)
        }
        return nativeCall
    }

    private fun finishPortfolioStream(nativeCall: Call) {
        synchronized(portfolioStreamLock) {
            activePortfolioStreamCalls.remove(nativeCall)
        }
    }

    private fun openUtf8SseReader(stream: InputStream): BufferedReader {
        val decoder = Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPLACE)
            .onUnmappableCharacter(CodingErrorAction.REPLACE)
        return BufferedReader(InputStreamReader(stream, decoder))
    }

    private fun streamLifecycleCode(value: Any?, depth: Int, remainingNodes: IntArray): String? {
        if (depth > 6 || remainingNodes[0] <= 0) return null
        remainingNodes[0] -= 1

        if (value is String && STREAM_LIFECYCLE_STATUSES.containsKey(value)) return value
        when (value) {
            is JSONObject -> {
                val keys = value.keys()
                var entries = 0
                while (keys.hasNext() && entries < 32) {
                    val key = keys.next()
                    streamLifecycleCode(value.opt(key), depth + 1, remainingNodes)?.let {
                        return it
                    }
                    entries += 1
                }
            }
            is JSONArray -> {
                val limit = minOf(value.length(), 32)
                for (index in 0 until limit) {
                    streamLifecycleCode(value.opt(index), depth + 1, remainingNodes)?.let {
                        return it
                    }
                }
            }
        }
        return null
    }

    private fun readBoundedStreamErrorBody(response: Response): String {
        val body = response.body ?: return ""
        val contentLength = body.contentLength()
        if (contentLength > MAX_STREAM_ERROR_BODY_BYTES) return ""

        return try {
            body.byteStream().use { input ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(4096)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    if (output.size() + count > MAX_STREAM_ERROR_BODY_BYTES) return ""
                    output.write(buffer, 0, count)
                }
                output.toString(Charsets.UTF_8.name())
            }
        } catch (_: Exception) {
            ""
        }
    }

    private fun containsExactString(target: String, value: Any?, depth: Int, remainingNodes: IntArray): Boolean {
        if (depth > 6 || remainingNodes[0] <= 0) return false
        remainingNodes[0] -= 1

        if (value is String) return value == target
        when (value) {
            is JSONObject -> {
                val keys = value.keys()
                var entries = 0
                while (keys.hasNext() && entries < 32) {
                    val key = keys.next()
                    if (containsExactString(target, value.opt(key), depth + 1, remainingNodes)) return true
                    entries += 1
                }
            }
            is JSONArray -> {
                val limit = minOf(value.length(), 32)
                for (index in 0 until limit) {
                    if (containsExactString(target, value.opt(index), depth + 1, remainingNodes)) return true
                }
            }
        }
        return false
    }

    // Response text fragments that mean the vault-owner token itself is invalid,
    // mirroring the web classifier (`classifyVaultOwnerAuthFailure`).
    private val vaultOwnerInvalidTextMarkers = listOf(
        "token has been revoked",
        "invalid token",
        "token validation failed",
    )

    private fun carriesVaultOwnerInvalidTextMarker(payload: Any?, rawBody: String): Boolean {
        val reason = (payload as? JSONObject)?.let { obj ->
            obj.optString("error").takeIf { it.isNotEmpty() && obj.opt("error") is String }
                ?: obj.optString("detail").takeIf { it.isNotEmpty() && obj.opt("detail") is String }
                ?: obj.optString("details").takeIf { it.isNotEmpty() && obj.opt("details") is String }
        }
        val text = (reason ?: rawBody).lowercase()
        return vaultOwnerInvalidTextMarkers.any { text.contains(it) }
    }

    private fun streamBridgeErrorCode(statusCode: Int, body: String): String {
        var payload: Any? = null
        if (body.isNotBlank() && body.toByteArray(Charsets.UTF_8).size <= MAX_STREAM_ERROR_BODY_BYTES) {
            try {
                payload = JSONTokener(body).nextValue()
                val code = streamLifecycleCode(payload, 0, intArrayOf(64))
                if (code != null && STREAM_LIFECYCLE_STATUSES[code] == statusCode) return code
            } catch (_: Exception) {
                // Malformed or non-JSON error bodies never become machine codes.
            }
        }
        if (statusCode == 401 || statusCode == 403) {
            // A bare 401/403 can also be an ordinary feature/permission refusal
            // after a valid owner check (e.g. a disabled connector). Only an
            // explicit invalid-owner code or message should clear Vault custody.
            if (payload != null && containsExactString("AUTH_VAULT_OWNER_INVALID", payload, 0, intArrayOf(64))) {
                return "AUTH_VAULT_OWNER_INVALID"
            }
            if (carriesVaultOwnerInvalidTextMarker(payload, body)) return "AUTH_VAULT_OWNER_INVALID"
            return "HUSHH_HTTP_$statusCode"
        }
        return "HUSHH_HTTP_$statusCode"
    }

    private fun rejectStreamHttpError(pluginCall: PluginCall, response: Response) {
        val statusCode = response.code
        val code = streamBridgeErrorCode(statusCode, readBoundedStreamErrorBody(response))
        runOnUiThreadSafe { pluginCall.reject("Stream request was rejected.", code) }
    }
    
    @PluginMethod
    fun grantConsent(call: PluginCall) {
        val userId = call.getString("userId") ?: run {
            call.reject("Missing userId")
            return
        }
        
        val scopesArray = call.getArray("scopes") ?: run {
            call.reject("Missing scopes")
            return
        }
        
        // Bootstrap route: backend requires Firebase ID token (NOT VAULT_OWNER).
        val authToken = call.getString("authToken") ?: run {
            call.reject("Missing authToken (Firebase ID token)")
            return
        }
        val backendUrl = getBackendUrl(call)
        val url = "$backendUrl/api/kai/consent/grant"
        
        val json = JSONObject().apply {
            put("user_id", userId)
            put("scopes", scopesArray)
        }
        
        val body = json.toString().toRequestBody("application/json".toMediaType())
        
        val requestBuilder = Request.Builder().url(url).post(body)
        
        requestBuilder.addHeader("Authorization", "Bearer $authToken")
        
        val request = requestBuilder.build()
        val pluginCall = call // Rename to avoid shadowing in callback
        
        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: okhttp3.Call, e: IOException) {
                val errorMsg = "Network error: ${e.message} | backendUrl: $backendUrl"
                android.util.Log.e(TAG, "❌ [analyze] $errorMsg")
                pluginCall.reject(errorMsg)
            }
            
            override fun onResponse(call: okhttp3.Call, response: Response) {
                response.use { res ->
                    val responseBody = res.body?.string()
                    if (!res.isSuccessful || responseBody == null) {
                        pluginCall.reject("Request failed: ${res.code}")
                        return
                    }
                    try {
                        // Normalize to TS contract: { token, expires_at }
                        val json = JSONObject(responseBody)
                        val tokensObj = json.optJSONObject("tokens")
                        if (tokensObj != null) {
                            val token =
                                tokensObj.optString("agent.kai.analyze").takeIf { it.isNotBlank() }
                                    ?: run {
                                        val keys = tokensObj.keys()
                                        if (keys.hasNext()) tokensObj.optString(keys.next()) else ""
                                    }
                            val expiresAt = json.optString("expires_at", "")
                            pluginCall.resolve(JSObject().apply {
                                put("token", token)
                                put("expires_at", expiresAt)
                            })
                        } else {
                            pluginCall.resolve(JSObject(responseBody))
                        }
                    } catch (e: Exception) {
                        pluginCall.reject("JSON parsing error: ${e.message}")
                    }
                }
            }
        })
    }
    
    @PluginMethod
    fun analyze(call: PluginCall) {
        val userId = call.getString("userId") ?: run {
            call.reject("Missing userId")
            return
        }
        val ticker = call.getString("ticker") ?: run {
            call.reject("Missing ticker")
            return
        }
        val consentToken = call.getString("consentToken") ?: run {
            call.reject("Missing consentToken")
            return
        }
        val riskProfile = call.getString("riskProfile") ?: run {
            call.reject("Missing riskProfile")
            return
        }
        val processingMode = call.getString("processingMode") ?: run {
            call.reject("Missing processingMode")
            return
        }
        
        // Consent-gated: requires VAULT_OWNER token
        val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
            call.reject("Missing vaultOwnerToken")
            return
        }
        val contextObj = call.getObject("context") // Optional context object
        val backendUrl = getBackendUrl(call)
        val url = "$backendUrl/api/kai/analyze"
        
        val json = JSONObject().apply {
            put("user_id", userId)
            put("ticker", ticker)
            put("consent_token", consentToken)
            put("risk_profile", riskProfile)
            put("processing_mode", processingMode)
            // Include context if provided
            if (contextObj != null) {
                put("context", contextObj)
            }
        }
        
        val body = json.toString().toRequestBody("application/json".toMediaType())
        
        val requestBuilder = Request.Builder().url(url).post(body)
        
        requestBuilder.addHeader("Authorization", "Bearer $vaultOwnerToken")
        
        val request = requestBuilder.build()
        val pluginCall = call
        
        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: okhttp3.Call, e: IOException) {
                val errorMsg = "Network error: ${e.message} | backendUrl: $backendUrl"
                android.util.Log.e(TAG, "❌ [analyze] $errorMsg")
                pluginCall.reject(errorMsg)
            }
            
            override fun onResponse(call: okhttp3.Call, response: Response) {
                response.use { res ->
                    val responseBody = res.body?.string()
                    val truncatedBody = if (responseBody != null && responseBody.length > 200) responseBody.take(200) + "..." else responseBody

                    if (!res.isSuccessful || responseBody == null) {
                        val errorMsg = "Request failed: HTTP ${res.code} | backendUrl: $backendUrl" +
                            if (truncatedBody != null) " | body: $truncatedBody" else ""
                        android.util.Log.e(TAG, "❌ [analyze] $errorMsg")
                        pluginCall.reject(errorMsg)
                        return
                    }

                    try {
                        // Return full response directly, matching web plugin
                        val result = JSObject(responseBody)
                        pluginCall.resolve(result)
                    } catch (e: Exception) {
                        val errorMsg = "JSON parsing error: ${e.message} | backendUrl: $backendUrl"
                        android.util.Log.e(TAG, "❌ [analyze] $errorMsg")
                        pluginCall.reject(errorMsg)
                    }
                }
            }
        })
    }

    @PluginMethod
    fun analyzePortfolioLosers(call: PluginCall) {
        val userId = call.getString("userId") ?: run {
            call.reject("Missing userId")
            return
        }

        val losersArray = call.getArray("losers") ?: run {
            call.reject("Missing losers")
            return
        }

        val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
            call.reject("Missing vaultOwnerToken")
            return
        }

        val thresholdPct = call.getDouble("thresholdPct") ?: -5.0
        val maxPositions = call.getInt("maxPositions") ?: 10

        val backendUrl = getBackendUrl(call)
        val url = "$backendUrl/api/kai/portfolio/analyze-losers"

        val json = JSONObject().apply {
            put("user_id", userId)
            put("losers", losersArray)
            put("threshold_pct", thresholdPct)
            put("max_positions", maxPositions)
        }

        val body = json.toString().toRequestBody("application/json".toMediaType())
        val requestBuilder = Request.Builder().url(url).post(body)
        requestBuilder.addHeader("Authorization", "Bearer $vaultOwnerToken")

        val request = requestBuilder.build()
        val pluginCall = call

        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: okhttp3.Call, e: IOException) {
                val errorMsg = "Network error: ${e.message} | backendUrl: $backendUrl"
                android.util.Log.e(TAG, "❌ [analyzePortfolioLosers] $errorMsg")
                pluginCall.reject(errorMsg)
            }

            override fun onResponse(call: okhttp3.Call, response: Response) {
                response.use { res ->
                    val responseBody = res.body?.string()
                    val truncatedBody =
                        if (responseBody != null && responseBody.length > 500) responseBody.take(500) + "..." else responseBody

                    if (!res.isSuccessful || responseBody == null) {
                        val errorMsg = "Request failed: HTTP ${res.code} | backendUrl: $backendUrl" +
                            if (truncatedBody != null) " | body: $truncatedBody" else ""
                        android.util.Log.e(TAG, "❌ [analyzePortfolioLosers] $errorMsg")
                        pluginCall.reject(errorMsg)
                        return
                    }

                    try {
                        val result = JSObject(responseBody)
                        pluginCall.resolve(result)
                    } catch (e: Exception) {
                        val errorMsg = "JSON parsing error: ${e.message} | backendUrl: $backendUrl"
                        android.util.Log.e(TAG, "❌ [analyzePortfolioLosers] $errorMsg")
                        pluginCall.reject(errorMsg)
                    }
                }
            }
        })
    }
    
    @PluginMethod
    fun importPortfolio(call: PluginCall) {
        android.util.Log.d(TAG, "🔍 importPortfolio called")
        
        val userId = call.getString("userId") ?: run {
            call.reject("Missing userId")
            return
        }
        val fileName = call.getString("fileName") ?: run {
            call.reject("Missing fileName")
            return
        }
        val mimeType = call.getString("mimeType") ?: run {
            call.reject("Missing mimeType")
            return
        }
        // Use VAULT_OWNER token for consent-gated access
        val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
            call.reject("Missing vaultOwnerToken")
            return
        }
        val fileBase64 = call.getString("fileBase64") ?: run {
            call.reject("Missing fileBase64")
            return
        }
        
        // Decode base64 file content
        val fileData: ByteArray
        try {
            fileData = android.util.Base64.decode(fileBase64, android.util.Base64.DEFAULT)
        } catch (e: Exception) {
            android.util.Log.e(TAG, "❌ Invalid base64 file content: ${e.message}")
            call.reject("Invalid base64 file content")
            return
        }
        
        // Check file size (max 25MB)
        if (fileData.size > 25 * 1024 * 1024) {
            android.util.Log.e(TAG, "❌ File too large: ${fileData.size} bytes")
            call.reject("File too large. Maximum size is 25MB.")
            return
        }
        
        val backendUrl = getBackendUrl(call)
        val url = "$backendUrl/api/kai/portfolio/import"
        
        android.util.Log.d(TAG, "🌐 URL: $url")
        android.util.Log.d(TAG, "📁 File: $fileName (${fileData.size} bytes)")
        
        // Build multipart request body
        val requestBody = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("user_id", userId)
            .addFormDataPart(
                "file",
                fileName,
                fileData.toRequestBody(mimeType.toMediaType())
            )
            .build()
        
        val request = Request.Builder()
            .url(url)
            .post(requestBody)
            .addHeader("Authorization", "Bearer $vaultOwnerToken")
            .build()
        
        val pluginCall = call
        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: okhttp3.Call, e: IOException) {
                val errorMsg = "Network error: ${e.message} | backendUrl: $backendUrl"
                android.util.Log.e(TAG, "❌ [importPortfolio] $errorMsg")
                pluginCall.reject(errorMsg)
            }
            
            override fun onResponse(call: okhttp3.Call, response: Response) {
                response.use { res ->
                    val responseBody = res.body?.string()
                    val truncatedBody = if (responseBody != null && responseBody.length > 500) {
                        responseBody.take(500) + "..."
                    } else {
                        responseBody
                    }

                    if (!res.isSuccessful || responseBody == null) {
                        val errorMsg = "Request failed: HTTP ${res.code} | backendUrl: $backendUrl" +
                            if (truncatedBody != null) " | body: $truncatedBody" else ""
                        android.util.Log.e(TAG, "❌ [importPortfolio] $errorMsg")
                        pluginCall.reject(errorMsg)
                        return
                    }

                    try {
                        val result = JSObject(responseBody)
                        android.util.Log.d(TAG, "✅ importPortfolio success: holdings=${result.optInt("holdings_count", -1)}")
                        pluginCall.resolve(result)
                    } catch (e: Exception) {
                        val errorMsg = "JSON parsing error: ${e.message} | backendUrl: $backendUrl"
                        android.util.Log.e(TAG, "❌ [importPortfolio] $errorMsg")
                        pluginCall.reject(errorMsg)
                    }
                }
            }
        })
    }

    /** Emit one canonical SSE envelope to JS on the main thread. */
    private fun emitPortfolioStreamEvent(envelope: JSObject) {
        runOnUiThreadSafe { notifyListeners(PORTFOLIO_STREAM_EVENT, envelope) }
    }

    /** Emit one canonical SSE envelope to JS on the main thread. */
    private fun emitKaiStreamEvent(envelope: JSObject) {
        runOnUiThreadSafe { notifyListeners(KAI_STREAM_EVENT, envelope) }
    }

    private fun parseSsePayloadObject(dataText: String): JSObject? {
        return try {
            val parsed = JSONTokener(dataText).nextValue()
            when (parsed) {
                is JSONObject -> JSObject(parsed.toString())
                is String -> {
                    val nested = parsed.trim()
                    if (nested.startsWith("{") && nested.endsWith("}")) JSObject(nested) else null
                }
                else -> null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun emitPortfolioSseBlock(eventName: String?, eventId: String?, dataText: String) {
        val payload = parseSsePayloadObject(dataText) ?: JSObject().apply { put("raw", dataText) }
        val eventType = eventName ?: "message"
        val envelope = JSObject()
        envelope.put("event", eventType)
        envelope.put("id", eventId ?: "")
        envelope.put("data", payload)
        emitPortfolioStreamEvent(envelope)
    }

    private fun emitKaiSseBlock(eventName: String?, eventId: String?, dataText: String) {
        val payload = parseSsePayloadObject(dataText) ?: JSObject().apply { put("message", dataText) }
        val eventType = eventName ?: "message"

        val envelope = JSObject()
        envelope.put("event", eventType)
        envelope.put("id", eventId ?: "")
        envelope.put("data", payload)
        emitKaiStreamEvent(envelope)
    }

    private fun processSseBlock(block: String, onBlock: (String?, String?, String) -> Unit) {
        var eventName: String? = null
        var eventId: String? = null
        val dataLines = mutableListOf<String>()
        for (line in block.split('\n')) {
            val trimmed = line.trim()
            when {
                trimmed.startsWith("event:") -> {
                    eventName = trimmed.removePrefix("event:").trim().ifEmpty { null }
                }
                trimmed.startsWith("id:") -> {
                    eventId = trimmed.removePrefix("id:").trim().ifEmpty { null }
                }
                trimmed.startsWith("data:") -> {
                    dataLines.add(trimmed.removePrefix("data:").trim())
                }
            }
        }
        if (dataLines.isEmpty()) return
        onBlock(eventName, eventId, dataLines.joinToString("\n"))
    }

    private fun processSseStream(
        reader: BufferedReader,
        shouldContinue: () -> Boolean = { true },
        onBlock: (String?, String?, String) -> Unit,
    ) {
        val block = StringBuilder()
        var line: String? = null
        while (shouldContinue() && reader.readLine().also { line = it } != null) {
            if (!shouldContinue()) break
            val current = line ?: continue
            if (current.isBlank()) {
                if (block.isNotEmpty()) {
                    if (!shouldContinue()) break
                    processSseBlock(block.toString(), onBlock)
                    block.setLength(0)
                }
                continue
            }
            block.append(current).append('\n')
        }
        if (shouldContinue() && block.isNotEmpty()) {
            processSseBlock(block.toString(), onBlock)
        }
    }

    @PluginMethod
    fun streamKaiAnalysis(call: PluginCall) {
        val bodyObj = call.getObject("body") ?: run {
            call.reject("Missing body")
            return
        }
        val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
            call.reject("Missing vaultOwnerToken")
            return
        }

        val backendUrl = getBackendUrl(call)
        val runId = bodyObj.optString("run_id", "").trim()
        val request =
            if (runId.isNotEmpty()) {
                val userId = bodyObj.optString("user_id", "").trim()
                if (userId.isEmpty()) {
                    call.reject("Missing user_id for run stream")
                    return
                }
                val cursor = maxOf(0, bodyObj.optInt("resume_cursor", 0))
                val encodedRunId = URLEncoder.encode(runId, "UTF-8")
                val encodedUserId = URLEncoder.encode(userId, "UTF-8")
                val url =
                    "$backendUrl/api/kai/analyze/run/$encodedRunId/stream?user_id=$encodedUserId&cursor=$cursor"
                Request.Builder()
                    .url(url)
                    .get()
                    .addHeader("Authorization", "Bearer $vaultOwnerToken")
                    .addHeader("Accept", "text/event-stream")
                    .addHeader("Cache-Control", "no-cache")
                    .addHeader("Accept-Encoding", "identity")
                    .build()
            } else {
                val url = "$backendUrl/api/kai/analyze/stream"
                val bodyStr = bodyObj.toString()
                val requestBody = bodyStr.toRequestBody("application/json".toMediaType())
                Request.Builder()
                    .url(url)
                    .post(requestBody)
                    .addHeader("Authorization", "Bearer $vaultOwnerToken")
                    .addHeader("Accept", "text/event-stream")
                    .addHeader("Cache-Control", "no-cache")
                    .addHeader("Accept-Encoding", "identity")
                    .build()
            }

        val pluginCall = call
        val nativeStreamCall = beginKaiStream(request, pluginCall) ?: return
        val isActiveKaiCall = {
            !destroyed.get() && !nativeStreamCall.isCanceled() && activeKaiStreamCall === nativeStreamCall
        }
        try {
            HushhSharedHttpClient.streamExecutor.execute {
                try {
                    var streamCompleted = false
                    nativeStreamCall.execute().use { response ->
                        if (!response.isSuccessful) {
                            rejectStreamHttpError(pluginCall, response)
                            return@use
                        }
                        val body = response.body ?: run {
                            runOnUiThreadSafe { pluginCall.reject("No response body") }
                            return@use
                        }
                        body.byteStream().use { stream ->
                            openUtf8SseReader(stream).use { reader ->
                                processSseStream(reader, shouldContinue = isActiveKaiCall) { eventName, eventId, dataText ->
                                    if (isActiveKaiCall()) {
                                        emitKaiSseBlock(eventName, eventId, dataText)
                                    }
                                }
                            }
                        }
                        streamCompleted = true
                    }
                    if (streamCompleted) {
                        if (!isActiveKaiCall() || kaiStreamCancelled) {
                            runOnUiThreadSafe { pluginCall.reject("Cancelled", "CANCELLED") }
                        } else {
                            runOnUiThreadSafe { pluginCall.resolve(JSObject().put("success", true)) }
                        }
                    }
                } catch (e: Exception) {
                    if (!isActiveKaiCall() || kaiStreamCancelled) {
                        runOnUiThreadSafe { pluginCall.reject("Cancelled", "CANCELLED") }
                    } else {
                        android.util.Log.e(TAG, "streamKaiAnalysis error: ${e.javaClass.simpleName}")
                        runOnUiThreadSafe { pluginCall.reject("Stream error: ${e.message}") }
                    }
                } finally {
                    finishKaiStream(nativeStreamCall)
                }
            }
        } catch (_: RejectedExecutionException) {
            finishKaiStream(nativeStreamCall)
            runOnUiThreadSafe { pluginCall.reject("Too many concurrent streams are open", "KAI_STREAM_BUSY") }
        }
    }

    @PluginMethod
    fun cancelKaiAnalysisStream(call: PluginCall) {
        val nativeCall = synchronized(kaiStreamLock) {
            kaiStreamCancelled = true
            activeKaiStreamCall.also { activeKaiStreamCall = null }
        }
        nativeCall?.cancel()
        call.resolve(JSObject().put("cancelled", nativeCall != null))
    }

    @PluginMethod
    fun streamPortfolioImport(call: PluginCall) {
        val userId = call.getString("userId") ?: run {
            call.reject("Missing userId")
            return
        }
        val fileName = call.getString("fileName") ?: run {
            call.reject("Missing fileName")
            return
        }
        val mimeType = call.getString("mimeType") ?: run {
            call.reject("Missing mimeType")
            return
        }
        val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
            call.reject("Missing vaultOwnerToken")
            return
        }
        val fileBase64 = call.getString("fileBase64") ?: run {
            call.reject("Missing fileBase64")
            return
        }
        val fileData: ByteArray
        try {
            fileData = android.util.Base64.decode(fileBase64, android.util.Base64.DEFAULT)
        } catch (e: Exception) {
            call.reject("Invalid base64 file content")
            return
        }
        if (fileData.size > 25 * 1024 * 1024) {
            call.reject("File too large. Maximum size is 25MB.")
            return
        }
        val backendUrl = getBackendUrl(call)
        val url = "$backendUrl/api/kai/portfolio/import/stream"
        val requestBody = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("user_id", userId)
            .addFormDataPart("file", fileName, fileData.toRequestBody(mimeType.toMediaType()))
            .build()
        val request = Request.Builder()
            .url(url)
            .post(requestBody)
            .addHeader("Authorization", "Bearer $vaultOwnerToken")
            .addHeader("Accept", "text/event-stream")
            .addHeader("Cache-Control", "no-cache")
            .addHeader("Accept-Encoding", "identity")
            .build()
        val pluginCall = call
        val nativeCall = beginPortfolioStream(request, pluginCall) ?: return
        val isActivePortfolioCall = { !destroyed.get() && !nativeCall.isCanceled() }
        try {
            HushhSharedHttpClient.streamExecutor.execute {
                try {
                    var streamCompleted = false
                    nativeCall.execute().use { response ->
                        if (!response.isSuccessful) {
                            rejectStreamHttpError(pluginCall, response)
                            return@use
                        }
                        val body = response.body ?: run {
                            runOnUiThreadSafe { pluginCall.reject("No response body") }
                            return@use
                        }
                        body.byteStream().use { stream ->
                            openUtf8SseReader(stream).use { reader ->
                                processSseStream(reader, shouldContinue = isActivePortfolioCall) { eventName, eventId, dataText ->
                                    if (isActivePortfolioCall()) {
                                        emitPortfolioSseBlock(eventName, eventId, dataText)
                                    }
                                }
                            }
                        }
                        streamCompleted = true
                    }
                    if (streamCompleted) {
                        if (!isActivePortfolioCall()) {
                            runOnUiThreadSafe { pluginCall.reject("Cancelled", "CANCELLED") }
                        } else {
                            runOnUiThreadSafe { pluginCall.resolve(JSObject().put("success", true)) }
                        }
                    }
                } catch (e: Exception) {
                    if (!isActivePortfolioCall()) {
                        runOnUiThreadSafe { pluginCall.reject("Cancelled", "CANCELLED") }
                    } else {
                        android.util.Log.e(TAG, "streamPortfolioImport error: ${e.javaClass.simpleName}")
                        runOnUiThreadSafe { pluginCall.reject("Stream error: ${e.message}") }
                    }
                } finally {
                    finishPortfolioStream(nativeCall)
                }
            }
        } catch (_: RejectedExecutionException) {
            finishPortfolioStream(nativeCall)
            runOnUiThreadSafe { pluginCall.reject("Too many concurrent streams are open", "KAI_STREAM_BUSY") }
        }
    }

    @PluginMethod
    fun streamPortfolioImportRun(call: PluginCall) {
        val runId = call.getString("runId") ?: run {
            call.reject("Missing runId")
            return
        }
        val userId = call.getString("userId") ?: run {
            call.reject("Missing userId")
            return
        }
        val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
            call.reject("Missing vaultOwnerToken")
            return
        }
        val cursor = call.getInt("cursor") ?: 0

        val backendUrl = getBackendUrl(call)
        val encodedRunId = URLEncoder.encode(runId, "UTF-8")
        val encodedUserId = URLEncoder.encode(userId, "UTF-8")
        val safeCursor = maxOf(0, cursor)
        val url =
            "$backendUrl/api/kai/portfolio/import/run/$encodedRunId/stream?user_id=$encodedUserId&cursor=$safeCursor"
        val request = Request.Builder()
            .url(url)
            .get()
            .addHeader("Authorization", "Bearer $vaultOwnerToken")
            .addHeader("Accept", "text/event-stream")
            .addHeader("Cache-Control", "no-cache")
            .addHeader("Accept-Encoding", "identity")
            .build()

        val pluginCall = call
        val nativeCall = beginPortfolioStream(request, pluginCall) ?: return
        val isActivePortfolioCall = { !destroyed.get() && !nativeCall.isCanceled() }
        try {
            HushhSharedHttpClient.streamExecutor.execute {
                try {
                    var streamCompleted = false
                    nativeCall.execute().use { response ->
                        if (!response.isSuccessful) {
                            rejectStreamHttpError(pluginCall, response)
                            return@use
                        }
                        val body = response.body ?: run {
                            runOnUiThreadSafe { pluginCall.reject("No response body") }
                            return@use
                        }
                        body.byteStream().use { stream ->
                            openUtf8SseReader(stream).use { reader ->
                                processSseStream(reader, shouldContinue = isActivePortfolioCall) { eventName, eventId, dataText ->
                                    if (isActivePortfolioCall()) {
                                        emitPortfolioSseBlock(eventName, eventId, dataText)
                                    }
                                }
                            }
                        }
                        streamCompleted = true
                    }
                    if (streamCompleted) {
                        if (!isActivePortfolioCall()) {
                            runOnUiThreadSafe { pluginCall.reject("Cancelled", "CANCELLED") }
                        } else {
                            runOnUiThreadSafe { pluginCall.resolve(JSObject().put("success", true)) }
                        }
                    }
                } catch (e: Exception) {
                    // The request URL carries user_id in its query, and Log.e is not
                    // silenced by Capacitor's loggingBehavior; log the type only.
                    if (!isActivePortfolioCall()) {
                        runOnUiThreadSafe { pluginCall.reject("Cancelled", "CANCELLED") }
                    } else {
                        android.util.Log.e(TAG, "streamPortfolioImportRun error: ${e.javaClass.simpleName}")
                        runOnUiThreadSafe { pluginCall.reject("Stream error: ${e.message}") }
                    }
                } finally {
                    finishPortfolioStream(nativeCall)
                }
            }
        } catch (_: RejectedExecutionException) {
            finishPortfolioStream(nativeCall)
            runOnUiThreadSafe { pluginCall.reject("Too many concurrent streams are open", "KAI_STREAM_BUSY") }
        }
    }

    @PluginMethod
    fun streamPortfolioAnalyzeLosers(call: PluginCall) {
        val bodyObj = call.getObject("body") ?: run {
            call.reject("Missing body")
            return
        }
        val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
            call.reject("Missing vaultOwnerToken")
            return
        }
        val backendUrl = getBackendUrl(call)
        val url = "$backendUrl/api/kai/portfolio/analyze-losers/stream"
        val bodyStr = bodyObj.toString()
        val requestBody = bodyStr.toRequestBody("application/json".toMediaType())
        val request = Request.Builder()
            .url(url)
            .post(requestBody)
            .addHeader("Authorization", "Bearer $vaultOwnerToken")
            .addHeader("Accept", "text/event-stream")
            .addHeader("Cache-Control", "no-cache")
            .addHeader("Accept-Encoding", "identity")
            .build()
        val pluginCall = call
        val nativeCall = beginPortfolioStream(request, pluginCall) ?: return
        val isActivePortfolioCall = { !destroyed.get() && !nativeCall.isCanceled() }
        try {
            HushhSharedHttpClient.streamExecutor.execute {
                try {
                    var streamCompleted = false
                    nativeCall.execute().use { response ->
                        if (!response.isSuccessful) {
                            rejectStreamHttpError(pluginCall, response)
                            return@use
                        }
                        val body = response.body ?: run {
                            runOnUiThreadSafe { pluginCall.reject("No response body") }
                            return@use
                        }
                        body.byteStream().use { stream ->
                            openUtf8SseReader(stream).use { reader ->
                                processSseStream(reader, shouldContinue = isActivePortfolioCall) { eventName, eventId, dataText ->
                                    if (isActivePortfolioCall()) {
                                        emitPortfolioSseBlock(eventName, eventId, dataText)
                                    }
                                }
                            }
                        }
                        streamCompleted = true
                    }
                    if (streamCompleted) {
                        if (!isActivePortfolioCall()) {
                            runOnUiThreadSafe { pluginCall.reject("Cancelled", "CANCELLED") }
                        } else {
                            runOnUiThreadSafe { pluginCall.resolve(JSObject().put("success", true)) }
                        }
                    }
                } catch (e: Exception) {
                    if (!isActivePortfolioCall()) {
                        runOnUiThreadSafe { pluginCall.reject("Cancelled", "CANCELLED") }
                    } else {
                        android.util.Log.e(TAG, "streamPortfolioAnalyzeLosers error: ${e.javaClass.simpleName}")
                        runOnUiThreadSafe { pluginCall.reject("Stream error: ${e.message}") }
                    }
                } finally {
                    finishPortfolioStream(nativeCall)
                }
            }
        } catch (_: RejectedExecutionException) {
            finishPortfolioStream(nativeCall)
            runOnUiThreadSafe { pluginCall.reject("Too many concurrent streams are open", "KAI_STREAM_BUSY") }
        }
    }

    @PluginMethod
    fun chat(call: PluginCall) {
        android.util.Log.d(TAG, "🔍 chat called")
        
        val userId = call.getString("userId") ?: run {
            call.reject("Missing userId")
            return
        }
        val message = call.getString("message") ?: run {
            call.reject("Missing message")
            return
        }
        // Use VAULT_OWNER token for consent-gated access
        val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
            call.reject("Missing vaultOwnerToken")
            return
        }
        
        val conversationId = call.getString("conversationId")
        val backendUrl = getBackendUrl(call)
        val url = "$backendUrl/api/kai/chat"
        
        android.util.Log.d(TAG, "🌐 URL: $url")
        
        val json = JSONObject().apply {
            put("user_id", userId)
            put("message", message)
            if (conversationId != null) {
                put("conversation_id", conversationId)
            }
        }
        
        val body = json.toString().toRequestBody("application/json".toMediaType())
        
        val request = Request.Builder()
            .url(url)
            .post(body)
            .addHeader("Authorization", "Bearer $vaultOwnerToken")
            .build()
        
        val pluginCall = call
        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: okhttp3.Call, e: IOException) {
                val errorMsg = "Network error: ${e.message} | backendUrl: $backendUrl"
                android.util.Log.e(TAG, "❌ [chat] $errorMsg")
                pluginCall.reject(errorMsg)
            }
            
            override fun onResponse(call: okhttp3.Call, response: Response) {
                response.use { res ->
                    val responseBody = res.body?.string()
                    val truncatedBody = if (responseBody != null && responseBody.length > 200) {
                        responseBody.take(200) + "..."
                    } else {
                        responseBody
                    }

                    if (!res.isSuccessful || responseBody == null) {
                        val errorMsg = "Request failed: HTTP ${res.code} | backendUrl: $backendUrl" +
                            if (truncatedBody != null) " | body: $truncatedBody" else ""
                        android.util.Log.e(TAG, "❌ [chat] $errorMsg")
                        pluginCall.reject(errorMsg)
                        return
                    }

                    try {
                        val result = JSObject(responseBody)
                        android.util.Log.d(TAG, "✅ chat success")
                        pluginCall.resolve(result)
                    } catch (e: Exception) {
                        val errorMsg = "JSON parsing error: ${e.message} | backendUrl: $backendUrl"
                        android.util.Log.e(TAG, "❌ [chat] $errorMsg")
                        pluginCall.reject(errorMsg)
                    }
                }
            }
        })
    }

    @PluginMethod
    fun getInitialChatState(call: PluginCall) {
        android.util.Log.d(TAG, "🔍 getInitialChatState called")
        
        val userId = call.getString("userId") ?: run {
            call.reject("Missing userId")
            return
        }
        
        // Use VAULT_OWNER token for consent-gated access
        val vaultOwnerToken = call.getString("vaultOwnerToken") ?: run {
            call.reject("Missing vaultOwnerToken")
            return
        }
        val backendUrl = getBackendUrl(call)
        val url = "$backendUrl/api/kai/chat/initial-state/$userId"
        
        android.util.Log.d(TAG, "🌐 URL: $url")
        
        val requestBuilder = Request.Builder()
            .url(url)
            .get()
            .addHeader("Authorization", "Bearer $vaultOwnerToken")
        
        val request = requestBuilder.build()
        val pluginCall = call
        
        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: okhttp3.Call, e: IOException) {
                val errorMsg = "Network error: ${e.message} | backendUrl: $backendUrl"
                android.util.Log.e(TAG, "❌ [getInitialChatState] $errorMsg")
                pluginCall.reject(errorMsg)
            }
            
            override fun onResponse(call: okhttp3.Call, response: Response) {
                response.use { res ->
                    val responseBody = res.body?.string()
                    val truncatedBody = if (responseBody != null && responseBody.length > 200) {
                        responseBody.take(200) + "..."
                    } else {
                        responseBody
                    }

                    if (!res.isSuccessful || responseBody == null) {
                        val errorMsg = "Request failed: HTTP ${res.code} | backendUrl: $backendUrl" +
                            if (truncatedBody != null) " | body: $truncatedBody" else ""
                        android.util.Log.e(TAG, "❌ [getInitialChatState] $errorMsg")
                        pluginCall.reject(errorMsg)
                        return
                    }

                    try {
                        val result = JSObject(responseBody)
                        android.util.Log.d(TAG, "✅ getInitialChatState success")
                        pluginCall.resolve(result)
                    } catch (e: Exception) {
                        val errorMsg = "JSON parsing error: ${e.message} | backendUrl: $backendUrl"
                        android.util.Log.e(TAG, "❌ [getInitialChatState] $errorMsg")
                        pluginCall.reject(errorMsg)
                    }
                }
            }
        })
    }
}
