package com.hussh.app

import android.webkit.WebView

/**
 * Decides whether an Android WebView long-press targets a browser-managed link,
 * image, or auto-detected entity whose native WebView context menu ("Open in
 * browser", "Copy link address", "Save image") must be suppressed so the
 * Capacitor shell behaves like a native app.
 *
 * Editable fields (EDIT_TEXT_TYPE) and general DOM regions (UNKNOWN_TYPE) are
 * left unconsumed so native Paste/Selection inside text inputs and custom web
 * long-press gestures (chat bubbles, feed rows, follow-ups) continue working.
 */
object NativeWebViewLongClickPolicy {
    @JvmStatic
    fun shouldConsumeBrowserLongClick(hitTestType: Int?): Boolean = when (hitTestType) {
        WebView.HitTestResult.SRC_ANCHOR_TYPE,
        WebView.HitTestResult.IMAGE_TYPE,
        WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE,
        WebView.HitTestResult.PHONE_TYPE,
        WebView.HitTestResult.EMAIL_TYPE,
        WebView.HitTestResult.GEO_TYPE -> true
        else -> false
    }
}

/**
 * Installs long-click and context-menu suppression for browser link/image
 * callouts on the Capacitor WebView without breaking keyboard paste/selection
 * in editable inputs or custom JS long-press menus in chat.
 */
internal object NativeWebViewLongClickGuard {
    fun install(webView: WebView) {
        webView.isLongClickable = true
        webView.setOnLongClickListener { view ->
            val target = (view as? WebView) ?: webView
            NativeWebViewLongClickPolicy.shouldConsumeBrowserLongClick(target.hitTestResult?.type)
        }
        webView.setOnCreateContextMenuListener { menu, view, _ ->
            val target = (view as? WebView) ?: webView
            if (NativeWebViewLongClickPolicy.shouldConsumeBrowserLongClick(target.hitTestResult?.type)) {
                menu?.clear()
            }
        }
    }
}
