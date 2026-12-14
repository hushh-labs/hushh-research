package com.hussh.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets
import java.util.Base64

class AndroidRuntimeEnvironmentGuardTest {
    private fun fakeJwt(payloadJson: String): String {
        val encoder = Base64.getUrlEncoder().withoutPadding()
        val header = encoder.encodeToString("""{"alg":"RS256","typ":"JWT"}""".toByteArray(StandardCharsets.UTF_8))
        val body = encoder.encodeToString(payloadJson.toByteArray(StandardCharsets.UTF_8))
        return "$header.$body.signature"
    }

    @Test
    fun darkProductionAndLiveProductionShareTheProductionBoundary() {
        val darkStage = AndroidRuntimeEnvironmentGuard.fingerprint("hushh-pda", "https://stage.api.hussh.ai")
        val liveProd = AndroidRuntimeEnvironmentGuard.fingerprint("hushh-pda", "https://api.hussh.ai")
        val uat = AndroidRuntimeEnvironmentGuard.fingerprint("hushh-pda-uat", "https://consent-protocol-f2gsa4kfsq-uc.a.run.app")

        assertEquals("hushh-pda|production", darkStage)
        assertEquals("hushh-pda|production", liveProd)
        assertEquals("hushh-pda-uat|uat", uat)

        assertFalse(
            AndroidRuntimeEnvironmentGuard.shouldResetForEnvironmentSwitch(
                storedFingerprint = darkStage,
                currentFingerprint = liveProd!!,
                cachedJwtToken = null,
                currentProjectId = "hushh-pda",
            )
        )
        assertTrue(
            AndroidRuntimeEnvironmentGuard.shouldResetForEnvironmentSwitch(
                storedFingerprint = uat,
                currentFingerprint = darkStage!!,
                cachedJwtToken = null,
                currentProjectId = "hushh-pda",
            )
        )
    }

    @Test
    fun firstUpgradeWithoutStoredBoundaryDetectsForeignUatJwt() {
        val uatJwt = fakeJwt("""{"aud":"hushh-pda-uat","iss":"https://securetoken.google.com/hushh-pda-uat"}""")
        val prodJwt = fakeJwt("""{"aud":"hushh-pda","iss":"https://securetoken.google.com/hushh-pda"}""")

        assertTrue(
            AndroidRuntimeEnvironmentGuard.shouldResetForEnvironmentSwitch(
                storedFingerprint = null,
                currentFingerprint = "hushh-pda|production",
                cachedJwtToken = uatJwt,
                currentProjectId = "hushh-pda",
            )
        )
        assertFalse(
            AndroidRuntimeEnvironmentGuard.shouldResetForEnvironmentSwitch(
                storedFingerprint = null,
                currentFingerprint = "hushh-pda|production",
                cachedJwtToken = prodJwt,
                currentProjectId = "hushh-pda",
            )
        )
    }
}
