// SPDX-License-Identifier: Apache-2.0
package com.hussh.app.plugins.HushhAuth

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GoogleSignInWebClientResolverTest {
    private val sharedClient = "1006304528804-3dnrnqrga1nrv9p823bos2itrg5bra1c.apps.googleusercontent.com"
    private val fallbackClient = "1006304528804-fallbackclient1234567890.apps.googleusercontent.com"

    @Test fun prefersExplicitWebClientIdWhenDefaultIsAbsentOnDevOrUat() {
        assertEquals(
            sharedClient,
            GoogleSignInWebClientResolver.resolve("  $sharedClient  ", null)
        )
        assertEquals(
            sharedClient,
            GoogleSignInWebClientResolver.resolve(sharedClient, "")
        )
    }

    @Test fun fallsBackToGoogleServicesDefaultWebClientIdOnProduction() {
        assertEquals(
            fallbackClient,
            GoogleSignInWebClientResolver.resolve("", fallbackClient)
        )
        assertEquals(
            fallbackClient,
            GoogleSignInWebClientResolver.resolve(null, " $fallbackClient ")
        )
    }

    @Test fun ignoresMalformedExplicitClientIdAndFallsBackSafely() {
        assertEquals(
            fallbackClient,
            GoogleSignInWebClientResolver.resolve("not-a-google-client-id", fallbackClient)
        )
        assertNull(GoogleSignInWebClientResolver.resolve("not-a-google-client-id", ""))
        assertNull(GoogleSignInWebClientResolver.resolve(null, null))
    }

    @Test fun wiresGradleAndPluginToSharedResolver() {
        val gradle = File("build.gradle").readText()
        assertTrue(gradle.contains("NEXT_PUBLIC_FIREBASE_GOOGLE_WEB_CLIENT_ID"))
        assertTrue(gradle.contains("""resValue "string", "firebase_google_web_client_id""""))

        val plugin = File(
            "src/main/java/com/hussh/app/plugins/HushhAuth/HushhAuthPlugin.kt"
        ).readText()
        assertTrue(plugin.contains("firebase_google_web_client_id"))
        assertTrue(plugin.contains("GoogleSignInWebClientResolver.resolve"))
    }
}
