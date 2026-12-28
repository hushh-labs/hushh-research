// SPDX-License-Identifier: Apache-2.0
package com.hussh.app.plugins.HushhAuth

/**
 * Resolves the Google OAuth Web Client ID passed to Android Google Sign-In's
 * `requestIdToken(...)`.
 *
 * All three Firebase Auth realms (`hushh-pda-dev`, `hushh-pda-uat`, `hushh-pda`)
 * share one verified Google OAuth Web Client ID while `com.hussh.app`'s Android
 * SHA-1 OAuth clients remain anchored to `hushh-pda` (Google Cloud enforces
 * global uniqueness on `(package_name, SHA-1)`). On Dev and Play Internal UAT
 * builds, `google-services.json` therefore omits `default_web_client_id`, so an
 * explicit build-configured Web Client ID takes precedence and Production builds
 * keep automatic fallback to `default_web_client_id`.
 */
internal object GoogleSignInWebClientResolver {
    private val GOOGLE_OAUTH_WEB_CLIENT_PATTERN =
        Regex("^[0-9]{4,32}-[A-Za-z0-9_-]{8,128}\\.apps\\.googleusercontent\\.com$")

    fun resolve(configuredClientId: String?, defaultWebClientId: String?): String? {
        val explicit = configuredClientId?.trim().orEmpty()
        if (explicit.isNotEmpty() && GOOGLE_OAUTH_WEB_CLIENT_PATTERN.matches(explicit)) {
            return explicit
        }
        val fallback = defaultWebClientId?.trim().orEmpty()
        return fallback.takeIf { it.isNotEmpty() }
    }
}
