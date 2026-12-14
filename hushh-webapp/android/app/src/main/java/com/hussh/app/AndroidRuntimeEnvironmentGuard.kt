package com.hussh.app

import android.content.Context
import android.util.Log
import android.webkit.CookieManager
import android.webkit.WebStorage
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.google.android.gms.auth.api.signin.GoogleSignIn
import com.google.android.gms.auth.api.signin.GoogleSignInOptions
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.FirebaseAuth
import org.json.JSONObject
import java.net.URI
import java.nio.charset.StandardCharsets

/**
 * Ensures an in-place Play Store / ADB install that switches identity/vault
 * environments (for example UAT `hushh-pda-uat` -> Dark Production `hushh-pda`)
 * starts with clean auth, vault keystore, preferences, and WebView storage,
 * while preserving same-environment upgrades (including Dark Prod <-> Prod).
 *
 * Android counterpart of iOS `HushhRuntimeEnvironmentGuard` in `AppDelegate.swift`.
 */
object AndroidRuntimeEnvironmentGuard {
    private const val TAG = "RuntimeEnvGuard"
    const val BOUNDARY_PREFS_NAME = "hushh_runtime_boundary"
    const val BOUNDARY_KEY = "hushh.runtime_env_boundary.v1"
    private const val AUTH_PREFS_NAME = "hushh_auth_prefs"
    private const val KEYSTORE_PREFS_NAME = "hushh_keystore_prefs"
    private const val CAPACITOR_PREFS_NAME = "CapacitorStorage"

    private val productionHosts = setOf(
        "api.hushh.ai",
        "api.hussh.ai",
        "api.hussh.si",
        "stage.api.hussh.ai",
        "stage.api.hussh.si",
        "consent-protocol-rpphvsc3tq-uc.a.run.app",
        "stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
        "one.hushh.ai",
        "one.hussh.ai",
        "one.hussh.si",
        "stage.one.hussh.ai",
        "stage.one.hussh.si",
        "stage.one.hushh.ai",
        "stage.one.hushh.si",
    )

    @JvmStatic
    fun classifyBackendLane(backendUrl: String?): String {
        val raw = backendUrl?.trim().orEmpty()
        if (raw.isEmpty()) return "unknown"
        val parsedHost = try {
            if (raw.contains("://")) {
                URI(raw).host.orEmpty()
            } else {
                raw.substringBefore("/").substringBefore(":")
            }
        } catch (_: Exception) {
            raw.substringBefore("/").substringBefore(":")
        }.trim().lowercase()
        if (parsedHost.isEmpty()) return "unknown"
        if (parsedHost in productionHosts) return "production"
        if ("uat" in parsedHost || "f2gsa4kfsq" in parsedHost) return "uat"
        if ("dev" in parsedHost || parsedHost == "localhost" || parsedHost == "127.0.0.1" || parsedHost == "10.0.2.2") {
            return "dev"
        }
        return parsedHost
    }

    @JvmStatic
    fun fingerprint(projectId: String?, backendUrl: String?): String? {
        val project = projectId?.trim()?.lowercase().orEmpty()
        if (project.isEmpty()) return null
        val lane = classifyBackendLane(backendUrl)
        return "$project|$lane"
    }

    /**
     * Pure RFC 4648 base64url decoder compatible with minSdk 24 and JVM unit tests
     * without requiring android.util.Base64 stubs or java.util.Base64 (API 26+).
     */
    internal fun decodeBase64Url(input: String): ByteArray? {
        val cleaned = input.trim().trimEnd('=')
        if (cleaned.isEmpty() || cleaned.length % 4 == 1) return null
        val out = ByteArray((cleaned.length * 3) / 4)
        var outIndex = 0
        var buffer = 0
        var bits = 0
        for (ch in cleaned) {
            val value = when (ch) {
                in 'A'..'Z' -> ch.code - 'A'.code
                in 'a'..'z' -> ch.code - 'a'.code + 26
                in '0'..'9' -> ch.code - '0'.code + 52
                '-', '+' -> 62
                '_', '/' -> 63
                else -> return null
            }
            buffer = (buffer shl 6) or value
            bits += 6
            if (bits >= 8) {
                bits -= 8
                out[outIndex++] = ((buffer shr bits) and 0xFF).toByte()
            }
        }
        return if (outIndex == out.size) out else out.copyOf(outIndex)
    }

    private fun extractJsonStringClaim(payloadJson: String, claim: String): String {
        val pattern = Regex(""""${Regex.escape(claim)}"\s*:\s*"([^"\\]*)"""")
        return pattern.find(payloadJson)?.groupValues?.getOrNull(1)?.trim()?.lowercase().orEmpty()
    }

    @JvmStatic
    fun jwtProjectMatches(token: String?, expectedProjectId: String?): Boolean {
        val rawToken = token?.trim().orEmpty()
        val expected = expectedProjectId?.trim()?.lowercase().orEmpty()
        if (rawToken.isEmpty() || expected.isEmpty()) return true
        val parts = rawToken.split(".")
        if (parts.size < 2) return false
        val payloadBytes = decodeBase64Url(parts[1]) ?: return false
        val payloadJson = String(payloadBytes, StandardCharsets.UTF_8)
        val aud = extractJsonStringClaim(payloadJson, "aud")
        val iss = extractJsonStringClaim(payloadJson, "iss")
        if (aud.isNotEmpty() && aud != expected) return false
        if (iss.isNotEmpty() && !iss.endsWith("/$expected")) return false
        return aud.isNotEmpty() || iss.isNotEmpty()
    }

    @JvmStatic
    fun shouldResetForEnvironmentSwitch(
        storedFingerprint: String?,
        currentFingerprint: String,
        cachedJwtToken: String?,
        currentProjectId: String?,
    ): Boolean {
        val stored = storedFingerprint?.trim().orEmpty()
        if (stored.isNotEmpty()) {
            return stored != currentFingerprint
        }
        val token = cachedJwtToken?.trim().orEmpty()
        if (token.isNotEmpty() && !jwtProjectMatches(token, currentProjectId)) {
            return true
        }
        return false
    }

    fun reconcileOnLaunch(context: Context) {
        val appContext = context.applicationContext ?: context
        val projectId = resolveFirebaseProjectId(appContext)
        val backendUrl = readBundledBackendUrl(appContext)
        val current = fingerprint(projectId, backendUrl) ?: return

        val boundaryPrefs = appContext.getSharedPreferences(BOUNDARY_PREFS_NAME, Context.MODE_PRIVATE)
        val stored = boundaryPrefs.getString(BOUNDARY_KEY, null)
        val cachedJwt = readCachedAuthIdToken(appContext)

        if (shouldResetForEnvironmentSwitch(stored, current, cachedJwt, projectId)) {
            Log.i(
                TAG,
                "Environment boundary shifted (${stored ?: "unrecorded"} -> $current); clearing cross-environment auth, vault keystore, and WebView storage"
            )
            performEnvironmentSwitchReset(appContext)
        }

        boundaryPrefs.edit().putString(BOUNDARY_KEY, current).commit()
    }

    private fun resolveFirebaseProjectId(context: Context): String? {
        return runCatching {
            val app = FirebaseApp.getApps(context).firstOrNull()
                ?: FirebaseApp.initializeApp(context)
            app?.options?.projectId
        }.getOrNull()
    }

    private fun readBundledBackendUrl(context: Context): String? {
        return runCatching {
            val raw = context.assets.open("capacitor.config.json")
                .bufferedReader(StandardCharsets.UTF_8)
                .use { it.readText() }
            val plugins = JSONObject(raw).optJSONObject("plugins") ?: return null
            val runtimeUrl = plugins.optJSONObject("HushhRuntime")?.optString("backendUrl", "").orEmpty().trim()
            if (runtimeUrl.isNotEmpty()) return runtimeUrl
            val vaultUrl = plugins.optJSONObject("HushhVault")?.optString("backendUrl", "").orEmpty().trim()
            vaultUrl.ifEmpty { null }
        }.getOrNull()
    }

    private fun readCachedAuthIdToken(context: Context): String? {
        return runCatching {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            val prefs = EncryptedSharedPreferences.create(
                context,
                AUTH_PREFS_NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
            prefs.getString("id_token", null)
        }.getOrNull()
    }

    private fun performEnvironmentSwitchReset(context: Context) {
        runCatching { FirebaseAuth.getInstance().signOut() }
        runCatching {
            GoogleSignIn.getClient(context, GoogleSignInOptions.DEFAULT_SIGN_IN).signOut()
        }
        clearEncryptedOrPlainPrefs(context, AUTH_PREFS_NAME)
        clearEncryptedOrPlainPrefs(context, KEYSTORE_PREFS_NAME)
        runCatching {
            context.getSharedPreferences(CAPACITOR_PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .clear()
                .commit()
        }
        runCatching {
            val cookies = CookieManager.getInstance()
            cookies.removeAllCookies(null)
            cookies.flush()
        }
        runCatching {
            WebStorage.getInstance().deleteAllData()
        }
    }

    private fun clearEncryptedOrPlainPrefs(context: Context, prefsName: String) {
        val cleared = runCatching {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                prefsName,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            ).edit().clear().commit()
        }.getOrDefault(false)
        if (!cleared) {
            runCatching { context.deleteSharedPreferences(prefsName) }
        }
    }
}
