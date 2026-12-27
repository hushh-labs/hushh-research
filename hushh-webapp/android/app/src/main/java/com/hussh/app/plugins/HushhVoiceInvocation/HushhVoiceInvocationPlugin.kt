package com.hussh.app.plugins.HushhVoiceInvocation

import android.Manifest
import android.content.Intent
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.net.Uri
import android.provider.Settings
import android.os.SystemClock
import android.util.Base64
import android.view.HapticFeedbackConstants
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.hussh.app.plugins.shared.AndroidAudioOwnership
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@CapacitorPlugin(name = "HushhVoiceInvocation", permissions = [Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO])])
class HushhVoiceInvocationPlugin : Plugin() {
    private var recording: CommandRecording? = null
    private var foreground = true
    private var foregroundSince = System.currentTimeMillis()

    @PluginMethod
    fun commandCaptureHaptic(call: PluginCall) {
        activity.runOnUiThread {
            if (recording?.id != call.getString("sessionId") || recording?.acceptsLevels != true) { call.resolve(); return@runOnUiThread }
            if (context.getSharedPreferences("hushh_settings", Context.MODE_PRIVATE).getBoolean("hapticFeedback", true)) {
                val feedback = when (call.getString("kind")) {
                    "ready" -> HapticFeedbackConstants.LONG_PRESS
                    "cancel" -> HapticFeedbackConstants.CLOCK_TICK
                    else -> null
                }
                if (feedback != null) bridge.webView.performHapticFeedback(feedback)
            }
            call.resolve()
        }
    }

    private fun permissionPayload(): JSObject = JSObject().apply {
        put("state", when (getPermissionState("microphone")) {
            PermissionState.GRANTED -> "granted"
            PermissionState.DENIED -> "denied"
            else -> "prompt"
        })
        put("sourcePlatform", "android")
    }

    @PluginMethod
    fun getCommandCapturePermission(call: PluginCall) { call.resolve(permissionPayload()) }

    @PluginMethod
    fun requestCommandCapturePermission(call: PluginCall) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) call.resolve(permissionPayload())
        else requestPermissionForAlias("microphone", call, "commandPermissionCallback")
    }

    @PermissionCallback
    private fun commandPermissionCallback(call: PluginCall) { call.resolve(permissionPayload()) }

    @PluginMethod
    fun openCommandCaptureSettings(call: PluginCall) {
        try {
            activity.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
            call.resolve(JSObject().put("opened", true))
        } catch (_: Exception) { call.resolve(JSObject().put("opened", false)) }
    }

    private fun rejectBusy(call: PluginCall) {
        call.reject("The microphone is already in use.", "audio_session_busy", JSObject().put("reason", "audio_session_busy"))
    }

    @PluginMethod
    @Synchronized
    fun startCommandCapture(call: PluginCall) {
        val id = call.getString("sessionId")
        if (id.isNullOrBlank() || id.length > 128) { call.reject("Invalid recording session."); return }
        val requestedAt = call.getDouble("requestedAtMs") ?: 0.0
        if (!foreground || requestedAt < foregroundSince || requestedAt > System.currentTimeMillis() + 1000) { call.reject("Recording gesture expired. Tap to record again."); return }
        if (recording?.released == true) recording = null
        if (recording != null) { rejectBusy(call); return }
        if (getPermissionState("microphone") != PermissionState.GRANTED) { call.reject("Microphone permission is required."); return }
        try {
            val command = CommandRecording(id, (call.getInt("maxDurationMs") ?: 60000).coerceIn(1, 60000)) { level, elapsedMs ->
                activity.runOnUiThread {
                    synchronized(this) {
                        if (recording?.id == id && recording?.acceptsLevels == true && foreground) {
                            notifyListeners("commandCaptureLevel", JSObject().put("sessionId", id).put("level", level).put("elapsedMs", elapsedMs))
                        }
                    }
                }
            }
            if (!command.start()) { rejectBusy(call); return }
            recording = command
            call.resolve(JSObject().put("sessionId", id))
        } catch (_: Exception) { recording?.cancel(); recording = null; call.reject("The microphone could not start.") }
    }

    @PluginMethod
    @Synchronized
    fun finishCommandCapture(call: PluginCall) {
        val active = recording
        if (active == null || active.id != call.getString("sessionId")) { call.reject("Recording expired or was cancelled."); return }
        recording = null
        try { call.resolve(active.finish()) }
        catch (_: Exception) { active.cancel(); call.reject("Recording could not be finalized.") }
    }

    @PluginMethod
    @Synchronized
    fun cancelCommandCapture(call: PluginCall) {
        val active = recording
        if (active == null || active.id != call.getString("sessionId")) { call.resolve(JSObject().put("cancelled", false)); return }
        active.cancel(); call.resolve(JSObject().put("cancelled", true))
    }

    @PluginMethod
    fun startLiveAudioSession(call: PluginCall) {
        // Android WebView handles full-duplex AEC through Chromium getUserMedia;
        // the native AVAudioSession .voiceChat lease is iOS-only.
        call.resolve(JSObject().apply {
            put("active", false)
            put("supported", false)
            put("hardwareAec", false)
            put("mode", "unsupported")
            put("route", "default")
        })
    }

    @PluginMethod
    fun stopLiveAudioSession(call: PluginCall) {
        call.resolve(JSObject().put("released", false))
    }

    @Synchronized
    private fun cancelActive() { foreground = false; recording?.cancel() }
    @Synchronized
    override fun handleOnResume() { foreground = true; foregroundSince = System.currentTimeMillis(); super.handleOnResume() }
    override fun handleOnPause() { cancelActive(); super.handleOnPause() }
    override fun handleOnDestroy() { cancelActive(); super.handleOnDestroy() }
}

/** Mono PCM16, bounded in memory. Stop unblocks read; finish drains before encoding. */
private class CommandRecording(val id: String, private val durationMs: Int, private val onLevel: (Double, Double) -> Unit) {
    private val limit = durationMs * 32
    private val pcm = ByteArrayOutputStream()
    private val done = CountDownLatch(1)
    private var recorder: AudioRecord? = null
    @Volatile private var running = false
    @Volatile private var cancelled = false
    @Volatile private var failed = false
    @Volatile private var finishing = false
    val released: Boolean get() = done.count == 0L && cancelled
    val acceptsLevels: Boolean get() = !cancelled && !finishing

    fun start(): Boolean {
        val lease = AndroidAudioOwnership.acquire(AndroidAudioOwnership.Kind.FOREGROUND_VOICE) ?: return false
        try {
            startReader(lease)
        } catch (failure: Throwable) {
            // No reader took ownership if setup or Thread.start failed.
            releaseInput(lease)
            throw failure
        }
        return true
    }

    @Suppress("MissingPermission")
    private fun startReader(lease: AndroidAudioOwnership.Lease) {
        val minimum = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        check(minimum > 0) { "Audio format unavailable" }
        val size = maxOf(4096, minimum)
        val input = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, 16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size)
        recorder = input
        check(input.state == AudioRecord.STATE_INITIALIZED) { "Audio unavailable" }
        input.startRecording()
        check(input.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        running = true
        val deadline = SystemClock.elapsedRealtime() + durationMs
        Thread({
            try {
                val buffer = ShortArray(size / 2)
                var levelSquares = 0.0
                var levelSamples = 0
                var lastLevelAt = SystemClock.elapsedRealtime()
                while (running && pcm.size() < limit && SystemClock.elapsedRealtime() < deadline) {
                    val count = input.read(buffer, 0, minOf(buffer.size, (limit - pcm.size()) / 2), AudioRecord.READ_NON_BLOCKING)
                    if (count > 0) {
                        for (index in 0 until count) {
                            val sample = buffer[index].toInt()
                            pcm.write(sample and 255); pcm.write((sample shr 8) and 255)
                            val normalized = sample / 32768.0
                            levelSquares += normalized * normalized
                        }
                        levelSamples += count
                        val now = SystemClock.elapsedRealtime()
                        if (acceptsLevels && now - lastLevelAt >= 50) {
                            onLevel(kotlin.math.sqrt(levelSquares / levelSamples).coerceIn(0.0, 1.0), pcm.size() / 32.0)
                            levelSquares = 0.0; levelSamples = 0; lastLevelAt = now
                        }
                    }
                    else if (count < 0 && running) { failed = true; break }
                    else if (finishing) break
                    else Thread.sleep(5)
                }
            } catch (_: Exception) { failed = true }
            finally { releaseInput(lease) }
        }, "OneCommandCapture").start()
    }

    private fun releaseInput(lease: AndroidAudioOwnership.Lease) {
        running = false
        val input = recorder
        recorder = null
        try {
            try { input?.stop() } catch (_: Exception) { }
            input?.release()
        } catch (_: Exception) {
            failed = true
        } finally {
            lease.release()
            if (cancelled) pcm.reset()
            done.countDown()
        }
    }

    private fun stop() {
        finishing = true // Drain available final samples; cancellation alone discards.
        if (!done.await(2, TimeUnit.SECONDS)) error("Audio finalization timed out")
    }

    fun finish(): JSObject {
        stop()
        if (cancelled || failed || pcm.size() == 0) error("Invalid recording")
        val audio = pcm.toByteArray()
        pcm.reset()
        val wav = ByteBuffer.allocate(44 + audio.size).order(ByteOrder.LITTLE_ENDIAN)
        wav.put("RIFF".toByteArray()).putInt(36 + audio.size).put("WAVEfmt ".toByteArray())
        wav.putInt(16).putShort(1).putShort(1).putInt(16000).putInt(32000).putShort(2).putShort(16)
        wav.put("data".toByteArray()).putInt(audio.size).put(audio)
        return JSObject().apply {
            put("sessionId", id); put("audioBase64", Base64.encodeToString(wav.array(), Base64.NO_WRAP))
            put("mimeType", "audio/wav"); put("sampleRate", 16000); put("channels", 1); put("durationMs", audio.size / 32.0)
        }
    }

    fun cancel() {
        cancelled = true
        running = false // Nonblocking reader owns release. Lifecycle never waits on the UI thread.
        if (done.count == 0L) pcm.reset()
    }
}
