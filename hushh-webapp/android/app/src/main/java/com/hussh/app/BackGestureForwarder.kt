package com.hussh.app

import android.os.SystemClock
import android.view.Choreographer
import android.webkit.WebView
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback

/**
 * Sends the system Back gesture to the page while the finger is still moving, so
 * the leaving screen can follow it (lib/navigation/android-back.ts).
 *
 * The Capacitor App plugin registers its own callback and only reports a finished
 * gesture. The dispatcher gives each gesture to one callback, the last enabled one
 * added, so this one is added after the plugin has loaded. It must be bound to the
 * activity lifecycle: both callbacks then leave on stop and return in the same
 * order on start, while an unbound one would end up under the plugin.
 *
 * A finished gesture the page does not claim, for example before the app has
 * loaded, is handed to the plugin. Back is therefore handled exactly once.
 */
internal class BackGestureForwarder private constructor(
    private val activity: ComponentActivity,
    private val webView: WebView,
) : OnBackPressedCallback(true), Choreographer.FrameCallback {

    private enum class Phase(val wireName: String) {
        START("start"), PROGRESS("progress"), CANCEL("cancel"), COMMIT("commit")
    }

    private var progress = 0f
    private var progressAt = 0L
    private var progressWaiting = false
    private var frameRequested = false

    override fun handleOnBackStarted(backEvent: BackEventCompat) {
        record(backEvent.progress)
        progressWaiting = false
        send(Phase.START)
    }

    override fun handleOnBackProgressed(backEvent: BackEventCompat) {
        record(backEvent.progress)
        progressWaiting = true
        if (!frameRequested) sendWaitingProgress()
    }

    override fun handleOnBackCancelled() {
        progressWaiting = false
        send(Phase.CANCEL)
    }

    override fun handleOnBackPressed() {
        progressWaiting = false
        webView.evaluateJavascript(script(Phase.COMMIT)) { claimed ->
            if (claimed != "true") handToAppPlugin()
        }
    }

    /** One progress message per display frame: the newest value, once the frame turns. */
    override fun doFrame(frameTimeNanos: Long) {
        frameRequested = false
        if (progressWaiting) sendWaitingProgress()
    }

    private fun sendWaitingProgress() {
        progressWaiting = false
        frameRequested = true
        Choreographer.getInstance().postFrameCallback(this)
        send(Phase.PROGRESS)
    }

    private fun record(value: Float) {
        progress = if (value.isFinite()) value.coerceIn(0f, 1f) else 0f
        progressAt = SystemClock.uptimeMillis()
    }

    private fun send(phase: Phase) {
        if (!activity.isDestroyed) webView.evaluateJavascript(script(phase), null)
    }

    /** Built only from a fixed phase name and numbers. True when the page claimed it. */
    private fun script(phase: Phase): String =
        "!window.dispatchEvent(new CustomEvent('hushh-native-back',{cancelable:true,detail:{" +
            "phase:'${phase.wireName}',progress:$progress,progressAt:$progressAt," +
            "at:${SystemClock.uptimeMillis()}}}))"

    private fun handToAppPlugin() {
        if (activity.isDestroyed) return
        isEnabled = false
        try {
            activity.onBackPressedDispatcher.onBackPressed()
        } finally {
            isEnabled = true
        }
    }

    companion object {
        /** Call after BridgeActivity.onCreate, which loads the App plugin. */
        fun install(activity: ComponentActivity, webView: WebView) {
            activity.onBackPressedDispatcher.addCallback(activity, BackGestureForwarder(activity, webView))
        }
    }
}
