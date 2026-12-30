package com.hussh.app

import android.webkit.WebView
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeWebViewLongClickPolicyTest {
    @Test
    fun browserLinkImageAndEntityLongPressesAreConsumed() {
        val consumedTypes = listOf(
            WebView.HitTestResult.SRC_ANCHOR_TYPE,
            WebView.HitTestResult.IMAGE_TYPE,
            WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE,
            WebView.HitTestResult.PHONE_TYPE,
            WebView.HitTestResult.EMAIL_TYPE,
            WebView.HitTestResult.GEO_TYPE,
        )
        for (type in consumedTypes) {
            assertTrue(
                "Expected HitTestResult type $type to be consumed",
                NativeWebViewLongClickPolicy.shouldConsumeBrowserLongClick(type),
            )
        }
    }

    @Test
    fun editableFieldsAndCustomDomSurfacesRemainUnconsumed() {
        assertFalse(
            NativeWebViewLongClickPolicy.shouldConsumeBrowserLongClick(
                WebView.HitTestResult.EDIT_TEXT_TYPE
            )
        )
        assertFalse(
            NativeWebViewLongClickPolicy.shouldConsumeBrowserLongClick(
                WebView.HitTestResult.UNKNOWN_TYPE
            )
        )
        assertFalse(NativeWebViewLongClickPolicy.shouldConsumeBrowserLongClick(null))
    }
}
