package com.hussh.app

import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Choreographer
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import com.getcapacitor.BridgeActivity
import com.getcapacitor.WebViewListener
import java.util.ArrayDeque
import java.util.Locale
import kotlin.math.roundToInt

/**
 * Streams Android API 30+ IME inset animation frames on native VSync to the
 * WebView while keeping the WebView container height constant (`paddingBottom = 0`).
 *
 * - Coexists with `@capacitor/keyboard` (`KeyboardPlugin.load()`): uses
 *   `DISPATCH_MODE_CONTINUE_ON_SUBTREE` and queues a FIFO barrier on
 *   `bridge.execute` so `Keyboard.java` cannot overwrite `decorView`'s callback.
 * - Resets IPC dispatch state ONCE on `onPageCommitVisible` (never on
 *   `onPageLoaded`), replays settled state including `0` (`open = false`) when
 *   idle, and mirrors settled state on `window.__HUSHH_NATIVE_KEYBOARD_STATE__`.
 * - Recovers from Android 11 `onPrepare` cancellation (no `onStart`/`onEnd`) via
 *   a generation-checked post-next-drawn-frame fallback that reconciles live
 *   insets including `0`.
 * - Buffers safe-area root CSS updates while `animating == true` and flushes once
 *   after `onEnd` or `onPrepare`-cancel fallback.
 */
internal class KeyboardInsetForwarder private constructor(
    private val activity: ComponentActivity,
    private val webView: WebView,
    private val container: View,
) : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {

    private enum class Phase(val wireName: String) {
        START("start"),
        PROGRESS("progress"),
        END("end"),
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var animating = false
    private var awaitingStart = false
    private var prepareGeneration = 0
    private var lastOpen = false
    private var lastHeightDp = 0f
    private var targetHeightDp = 0f
    private var lastSafeAreaScript = ""

    private var hasPendingSafeArea = false
    private var pendingSafeTopPx = 0
    private var pendingSafeRightPx = 0
    private var pendingSafeBottomPx = 0
    private var pendingSafeLeftPx = 0

    private data class KeyboardFrame(
        val phase: Phase,
        val heightDp: Float,
        val targetDp: Float,
        val open: Boolean,
        val animated: Boolean,
        val direction: Int,
    )

    private var dispatchGeneration = 0
    private var inFlight = false
    private val pending = ArrayDeque<KeyboardFrame>()
    private var replayOnApply = false

    private fun density(): Float = activity.resources.displayMetrics.density.coerceAtLeast(1f)
    private fun pxToDp(px: Int): Float = if (px <= 0) 0f else ((px / density()) * 100f).roundToInt() / 100f
    private fun supportsSmoothIme(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R

    private fun attachWindowInsetsAnimationCallback() {
        if (activity.isDestroyed || !supportsSmoothIme()) return
        ViewCompat.setWindowInsetsAnimationCallback(activity.window.decorView, this)
    }

    private fun resetDispatchStateForNavigation() {
        dispatchGeneration += 1
        inFlight = false
        pending.clear()
        hasPendingSafeArea = false
        replayOnApply = true
        lastSafeAreaScript = ""
    }

    private fun readCurrentImeDp(insets: WindowInsetsCompat?): Pair<Float, Boolean> {
        val imeVisible = insets?.isVisible(WindowInsetsCompat.Type.ime()) ?: false
        val imePx = if (imeVisible) insets?.getInsets(WindowInsetsCompat.Type.ime())?.bottom ?: 0 else 0
        val dp = pxToDp(imePx)
        return Pair(dp, imeVisible && dp > 0f)
    }

    private fun reconcileAndDispatchEnd(insets: WindowInsetsCompat?) {
        val (currentDp, open) = readCurrentImeDp(insets)
        lastOpen = open
        lastHeightDp = currentDp
        targetHeightDp = currentDp
        dispatchKeyboard(Phase.END, currentDp, currentDp, open, animated = false)
    }

    private fun handleSafeArea(
        insets: WindowInsetsCompat,
        targetWebView: WebView = webView,
        deferForCombinedEnd: Boolean = false,
    ) {
        val smoothIme = supportsSmoothIme()
        val barInsets = insets.getInsets(
            WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        )
        val imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
        val safeBottomPx = if (!smoothIme && imeVisible) 0 else barInsets.bottom
        if (smoothIme && (animating || inFlight || deferForCombinedEnd)) {
            hasPendingSafeArea = true
            pendingSafeTopPx = barInsets.top
            pendingSafeRightPx = barInsets.right
            pendingSafeBottomPx = safeBottomPx
            pendingSafeLeftPx = barInsets.left
            return
        }
        hasPendingSafeArea = false
        publishSafeArea(barInsets.top, barInsets.right, safeBottomPx, barInsets.left, targetWebView)
    }

    private fun installListeners() {
        val smoothIme = supportsSmoothIme()

        ViewCompat.setOnApplyWindowInsetsListener(container) { view, windowInsets ->
            val imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime())
            val imeBottomPx = if (imeVisible) windowInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom else 0

            val bottomPad = if (smoothIme) 0 else imeBottomPx
            if (view.paddingLeft != 0 || view.paddingTop != 0 || view.paddingRight != 0 || view.paddingBottom != bottomPad) {
                view.setPadding(0, 0, 0, bottomPad)
            }

            val nextDp = if (smoothIme) pxToDp(imeBottomPx) else 0f
            val open = smoothIme && imeVisible && nextDp > 0f
            val willDispatchEnd = smoothIme && !animating && (replayOnApply || open != lastOpen || nextDp != lastHeightDp)

            // Defer safe-area into the same single evaluateJavascript call when END
            // dispatches on this pass so <html> never gets two consecutive root writes.
            handleSafeArea(windowInsets, deferForCombinedEnd = willDispatchEnd)

            if (willDispatchEnd) {
                lastOpen = open
                lastHeightDp = nextDp
                targetHeightDp = nextDp
                dispatchKeyboard(Phase.END, nextDp, nextDp, open, animated = false)
            }

            WindowInsetsCompat.CONSUMED
        }

        val bridge = (activity as? BridgeActivity)?.bridge
        if (smoothIme) {
            @Suppress("DEPRECATION")
            activity.window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
            attachWindowInsetsAnimationCallback()
            bridge?.execute { activity.runOnUiThread { attachWindowInsetsAnimationCallback() } }
            evalJs("window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__=true;")
        }

        bridge?.addWebViewListener(object : WebViewListener() {
            override fun onPageCommitVisible(view: WebView, url: String) {
                onDocumentCommitted(view)
            }

            override fun onPageLoaded(webView: WebView) {
                onDocumentLoaded(webView)
            }
        })

        container.post { ViewCompat.requestApplyInsets(container) }
    }

    override fun onPrepare(animation: WindowInsetsAnimationCompat) {
        if ((animation.typeMask and WindowInsetsCompat.Type.ime()) == 0) return
        animating = true
        awaitingStart = true
        val gen = ++prepareGeneration
        Choreographer.getInstance().postFrameCallback {
            mainHandler.post {
                if (activity.isDestroyed || gen != prepareGeneration || !awaitingStart) return@post
                awaitingStart = false
                animating = false
                reconcileAndDispatchEnd(ViewCompat.getRootWindowInsets(container))
                flushPendingSafeAreaIfIdle()
            }
        }
    }

    override fun onStart(
        animation: WindowInsetsAnimationCompat,
        bounds: WindowInsetsAnimationCompat.BoundsCompat,
    ): WindowInsetsAnimationCompat.BoundsCompat {
        if ((animation.typeMask and WindowInsetsCompat.Type.ime()) == 0) return bounds
        prepareGeneration += 1
        awaitingStart = false
        animating = true
        val rootInsets = ViewCompat.getRootWindowInsets(container)
        val targetOpen = rootInsets?.isVisible(WindowInsetsCompat.Type.ime()) ?: !lastOpen
        val endDp = if (targetOpen) pxToDp(bounds.upperBound.bottom) else 0f
        val startDp = if (!targetOpen && lastHeightDp <= 0f) pxToDp(bounds.upperBound.bottom) else lastHeightDp
        lastHeightDp = startDp
        targetHeightDp = endDp
        lastOpen = targetOpen
        dispatchKeyboard(Phase.START, startDp, endDp, targetOpen, animated = true)
        return bounds
    }

    override fun onProgress(
        insets: WindowInsetsCompat,
        runningAnimations: MutableList<WindowInsetsAnimationCompat>,
    ): WindowInsetsCompat {
        var hasIme = false
        for (i in 0 until runningAnimations.size) {
            if ((runningAnimations[i].typeMask and WindowInsetsCompat.Type.ime()) != 0) {
                hasIme = true
                break
            }
        }
        if (!hasIme) return insets

        val currentDp = pxToDp(insets.getInsets(WindowInsetsCompat.Type.ime()).bottom)
        if (currentDp != lastHeightDp) {
            val direction = currentDp.compareTo(lastHeightDp)
            lastHeightDp = currentDp
            dispatchKeyboard(Phase.PROGRESS, currentDp, targetHeightDp, lastOpen, animated = true, direction = direction)
        }
        return insets
    }

    override fun onEnd(animation: WindowInsetsAnimationCompat) {
        if ((animation.typeMask and WindowInsetsCompat.Type.ime()) == 0) return
        prepareGeneration += 1
        awaitingStart = false
        animating = false
        reconcileAndDispatchEnd(ViewCompat.getRootWindowInsets(container))
        flushPendingSafeAreaIfIdle()
    }

    private fun buildSafeAreaBody(topPx: Int, rightPx: Int, bottomPx: Int, leftPx: Int): String {
        val topDp = pxToDp(topPx)
        val rightDp = pxToDp(rightPx)
        val bottomDp = pxToDp(bottomPx)
        val leftDp = pxToDp(leftPx)
        return String.format(
            Locale.US,
            "var r=document.documentElement;if(r){" +
                "window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__=%s;" +
                "var sp=function(k,v){if(r.style.getPropertyValue(k)!==v)r.style.setProperty(k,v);};" +
                "sp('--app-native-safe-area-top','%.2fpx');" +
                "sp('--app-native-safe-area-bottom','%.2fpx');" +
                "sp('--safe-area-inset-top','%.2fpx');" +
                "sp('--safe-area-inset-right','%.2fpx');" +
                "sp('--safe-area-inset-bottom','%.2fpx');" +
                "sp('--safe-area-inset-left','%.2fpx');}",
            if (supportsSmoothIme()) "true" else "false",
            topDp, bottomDp, topDp, rightDp, bottomDp, leftDp,
        )
    }

    private fun buildSafeAreaScript(topPx: Int, rightPx: Int, bottomPx: Int, leftPx: Int): String =
        "(function(){try{${buildSafeAreaBody(topPx, rightPx, bottomPx, leftPx)}}catch(_){}})();"

    /** Consumes any buffered safe-area update so END writes safe-area + keyboard in one callback. */
    private fun consumePendingSafeAreaBody(): String {
        if (!hasPendingSafeArea) return ""
        hasPendingSafeArea = false
        val body = buildSafeAreaBody(pendingSafeTopPx, pendingSafeRightPx, pendingSafeBottomPx, pendingSafeLeftPx)
        val script = "(function(){try{$body}catch(_){}})();"
        if (script == lastSafeAreaScript) return ""
        lastSafeAreaScript = script
        return body
    }

    private fun publishSafeArea(
        topPx: Int,
        rightPx: Int,
        bottomPx: Int,
        leftPx: Int,
        targetWebView: WebView = webView,
    ) {
        val script = buildSafeAreaScript(topPx, rightPx, bottomPx, leftPx)
        if (script == lastSafeAreaScript) return
        lastSafeAreaScript = script
        if (!activity.isDestroyed) targetWebView.evaluateJavascript(script, null)
    }

    private fun flushPendingSafeAreaIfIdle() {
        if (animating || inFlight || !hasPendingSafeArea) return
        hasPendingSafeArea = false
        publishSafeArea(pendingSafeTopPx, pendingSafeRightPx, pendingSafeBottomPx, pendingSafeLeftPx)
    }

    private fun onDocumentCommitted(targetWebView: WebView) {
        activity.runOnUiThread {
            if (activity.isDestroyed) return@runOnUiThread
            resetDispatchStateForNavigation()
            val smoothIme = supportsSmoothIme()
            if (smoothIme && !animating) attachWindowInsetsAnimationCallback()
            val rootInsets = ViewCompat.getRootWindowInsets(container)
            if (rootInsets != null) {
                handleSafeArea(rootInsets, targetWebView, deferForCombinedEnd = smoothIme)
                if (smoothIme && animating) {
                    targetWebView.evaluateJavascript(
                        "window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__=true;window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__=true;",
                        null,
                    )
                } else if (smoothIme) {
                    reconcileAndDispatchEnd(rootInsets)
                }
            } else {
                if (smoothIme) {
                    val animFlag = if (animating) "window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__=true;" else ""
                    targetWebView.evaluateJavascript("window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__=true;$animFlag", null)
                }
                container.post { ViewCompat.requestApplyInsets(container) }
            }
        }
    }

    private fun onDocumentLoaded(targetWebView: WebView) {
        activity.runOnUiThread {
            if (activity.isDestroyed || animating) return@runOnUiThread
            val smoothIme = supportsSmoothIme()
            if (smoothIme) attachWindowInsetsAnimationCallback()

            if (inFlight) return@runOnUiThread
            val rootInsets = ViewCompat.getRootWindowInsets(container)
            if (rootInsets == null) {
                replayOnApply = smoothIme
                container.post { ViewCompat.requestApplyInsets(container) }
                return@runOnUiThread
            }
            handleSafeArea(rootInsets, targetWebView, deferForCombinedEnd = smoothIme)
            if (smoothIme) reconcileAndDispatchEnd(rootInsets)
        }
    }

    private fun dispatchKeyboard(
        phase: Phase,
        heightDp: Float,
        targetDp: Float,
        open: Boolean,
        animated: Boolean,
        direction: Int = 0,
    ) {
        if (activity.isDestroyed) return
        if (phase == Phase.END) replayOnApply = false
        val frame = KeyboardFrame(phase, heightDp, targetDp, open, animated, direction)
        if (!inFlight) {
            sendKeyboardNow(frame)
            return
        }
        // Keep both sides of a reversal even when the WebView trails the IME.
        val tail = pending.peekLast()
        if (phase == Phase.PROGRESS && tail?.phase == Phase.PROGRESS &&
            tail.open == open && tail.direction == direction) {
            pending.removeLast()
        }
        pending.addLast(frame)
    }

    private fun sendKeyboardNow(frame: KeyboardFrame) {
        if (activity.isDestroyed) return
        val (phase, heightDp, targetDp, open, animated) = frame
        val generation = dispatchGeneration
        inFlight = true
        val safeAreaInline = if (phase == Phase.END && !animating && pending.isEmpty()) consumePendingSafeAreaBody() else ""
        val stateAssignment = if (phase == Phase.END) {
            "window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__=false;window.__HUSHH_NATIVE_KEYBOARD_STATE__=d;"
        } else {
            "window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__=true;"
        }
        val script = String.format(
            Locale.US,
            "(function(){try{%swindow.__HUSHH_NATIVE_KEYBOARD_FORWARDER__=true;" +
                "var d={phase:'%s',heightDp:%.2f,targetDp:%.2f,open:%s,animated:%s,at:%d};%s" +
                "window.dispatchEvent(new CustomEvent('hushh-native-keyboard',{detail:d}));}catch(_){}})();",
            safeAreaInline,
            phase.wireName, heightDp, targetDp,
            if (open) "true" else "false",
            if (animated) "true" else "false",
            SystemClock.uptimeMillis(), stateAssignment,
        )
        webView.evaluateJavascript(script) {
            if (generation != dispatchGeneration || activity.isDestroyed) return@evaluateJavascript
            inFlight = false
            val next = pending.pollFirst()
            if (next != null) sendKeyboardNow(next) else flushPendingSafeAreaIfIdle()
        }
    }

    private fun evalJs(script: String) {
        if (!activity.isDestroyed) webView.evaluateJavascript(script, null)
    }

    companion object {
        /** Call right after configureEdgeToEdgeSystemBars() in MainActivity.onCreate. */
        fun install(activity: ComponentActivity, webView: WebView) {
            val container = (webView.parent as? View) ?: webView
            KeyboardInsetForwarder(activity, webView, container).installListeners()
        }
    }
}
