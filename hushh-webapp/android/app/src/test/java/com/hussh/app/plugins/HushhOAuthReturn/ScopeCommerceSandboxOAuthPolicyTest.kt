package com.hussh.app.plugins.HushhOAuthReturn

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ScopeCommerceSandboxOAuthPolicyTest {
    @Test
    fun requiresDebugSandboxIdentityAndExactBuildPin() {
        val pin = "https://scope-commerce-preview-123.us-central1.run.app"
        val callback = "$pin/one/profile/connectors/oauth/return?code=synthetic&state=synthetic"
        val policy = ScopeCommerceSandboxOAuthPolicy
        assertTrue(policy.admits(callback, pin, policy.packageName, true))
        assertFalse(policy.admits(callback, pin, policy.packageName, false))
        assertFalse(policy.admits(callback, pin, "com.hussh.app", true))
        for (badPin in listOf(null, "https://one.hushh.ai", "https://other.run.app", "$pin/", "$pin:443")) {
            assertFalse(policy.admits(callback, badPin, policy.packageName, true))
        }
        for (badReturn in listOf("https://other.run.app/one/profile/connectors/oauth/return", "$pin/one/profile/account", "$pin/one/profile/connectors/oauth/return#token", "$pin/%6fne/profile/connectors/oauth/return")) {
            assertFalse(policy.admits(badReturn, pin, policy.packageName, true))
        }
    }

    @Test
    fun admitsCanonicalAndDarkStagingAppLinkHostsOnly() {
        for (allowed in listOf(
            "one.hussh.si",
            "stage.one.hussh.si",
            "uat.one.hussh.si",
            "dev.one.hussh.si",
            "one.hushh.si",
            "stage.one.hushh.si",
            "uat.one.hushh.si",
            "dev.one.hushh.si",
            "one.hushh.ai",
            "stage.one.hushh.ai",
            "uat.one.hushh.ai",
            "dev.one.hushh.ai",
            "one.hussh.ai",
            "stage.one.hussh.ai",
            "uat.one.hussh.ai",
            "dev.one.hussh.ai",
        )) {
            assertTrue(NativeOAuthReturnHostPolicy.admitsHost(allowed))
        }
        for (blocked in listOf(null, "", "evil.example", "stage.one.hussh.ai.evil.example", "localhost")) {
            assertFalse(NativeOAuthReturnHostPolicy.admitsHost(blocked))
        }
    }
}
