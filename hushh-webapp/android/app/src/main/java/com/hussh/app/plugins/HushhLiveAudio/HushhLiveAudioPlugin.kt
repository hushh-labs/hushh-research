package com.hussh.app.plugins.HushhLiveAudio

import android.Manifest
import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.hussh.app.plugins.shared.AndroidAudioOwnership
import java.util.ArrayDeque

internal interface LiveAudioDevice {
    var mode: Int
    fun requestFocus(): Boolean
    fun selectRoute()
    fun open(): Boolean
    fun close()
    fun clearRoute()
    fun abandonFocus()
}

/** The plugin serializes start, lifecycle callbacks and focus loss on the same monitor. */
internal class LiveAudioLease(private val device: LiveAudioDevice) {
    private var owner: AndroidAudioOwnership.Lease? = null
    private var savedMode: Int? = null
    private var focused = false

    fun start(): String? {
        if (owner != null) return null
        owner = AndroidAudioOwnership.acquire(AndroidAudioOwnership.Kind.LIVE_VOICE) ?: return "audio_session_busy"
        val failure = try {
            focused = device.requestFocus()
            if (!focused) "activation_failed" else {
                savedMode = device.mode
                device.mode = AudioManager.MODE_IN_COMMUNICATION
                device.selectRoute()
                if (device.open()) return null
                "aec_unavailable"
            }
        } catch (_: Exception) { "activation_failed" }
        stop()
        return failure
    }

    fun stop() {
        val lease = owner ?: return
        owner = null
        try {
            savedMode?.let { prior ->
                runCatching { device.close() }
                runCatching { device.clearRoute() }
                runCatching { device.mode = prior }
            }
            if (focused) runCatching { device.abandonFocus() }
        } finally {
            savedMode = null
            focused = false
            lease.release()
        }
    }
}

/** Callbacks retain the actual session, since a later turn can reuse a client ID. */
internal class LiveSession<D : LiveAudioDevice>(val id: String, val device: D) {
    val lease = LiveAudioLease(device)
}

internal class LiveAudioLifecycle<D : LiveAudioDevice>(private val ended: (String, String) -> Unit) {
    var active: LiveSession<D>? = null
        private set
    var foreground = true
        private set

    fun start(session: LiveSession<D>): String? {
        if (!foreground) return "app_inactive"
        if (active != null) return "audio_session_busy"
        val failure = session.lease.start()
        if (failure == null) active = session
        return failure
    }

    fun stop(session: LiveSession<D>, reason: String) {
        if (session !== active) return
        active = null
        session.lease.stop()
        ended(session.id, reason)
    }

    fun pause(reason: String) {
        foreground = false
        active?.let { stop(it, reason) }
    }

    fun resume() { foreground = true }
}

/** Match web playback's first-seen turn order. Never evict a fence and replay late PCM. */
internal class TurnPlayback {
    private class Frame(val order: Int, val pcm: ByteArray, var offset: Int = 0)
    private val turns = mutableMapOf<String, Int>()
    private val pending = ArrayDeque<Frame>()
    private var fencedTurnOrder = 0
    private var buffered = 0

    private fun order(id: String) = turns.getOrPut(id) { turns.size + 1 }

    @Synchronized
    fun enqueue(turnId: String, pcm: ByteArray): Boolean {
        // At most two seconds of 24 kHz mono PCM16, even if the output route stalls.
        if (pcm.isEmpty() || pcm.size % 2 != 0 || pcm.size > 96_000 - buffered) return false
        val turn = order(turnId)
        if (turn <= fencedTurnOrder) return false
        pending.addLast(Frame(turn, pcm))
        buffered += pcm.size
        return true
    }

    @Synchronized
    fun pump(write: (ByteArray, Int, Int) -> Int): Boolean {
        val frame = pending.peekFirst() ?: return false
        val size = minOf(960, frame.pcm.size - frame.offset)
        val written = write(frame.pcm, frame.offset, size)
        check(written in 0..size)
        buffered -= written
        frame.offset += written
        if (frame.offset == frame.pcm.size) pending.removeFirst()
        return written > 0
    }

    @Synchronized
    fun flush(turnId: String, reset: () -> Unit) {
        val turn = order(turnId)
        if (turn <= fencedTurnOrder) return
        fencedTurnOrder = turn
        val iterator = pending.iterator()
        while (iterator.hasNext()) {
            val frame = iterator.next()
            if (frame.order <= turn) {
                buffered -= frame.pcm.size - frame.offset
                iterator.remove()
            }
        }
        reset()
    }
}

private const val INPUT_RATE = 16_000
private const val OUTPUT_RATE = 24_000
private const val FRAME_BYTES = INPUT_RATE / 50 * 2

@Suppress("DEPRECATION") // AudioFocusRequest starts at 26, communication devices at 31.
private class CommunicationDevice(
    private val manager: AudioManager,
    private val preferSpeaker: Boolean,
    private val interrupted: () -> Unit,
    private val capture: (Long, String) -> Unit,
) : LiveAudioDevice {
    private val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        if (change < 0) interrupted()
    }
    private var focusRequest: AudioFocusRequest? = null
    private var speakerBefore: Boolean? = null
    private var input: AudioRecord? = null
    private var output: AudioTrack? = null
    private var aec: AcousticEchoCanceler? = null
    private var noise: NoiseSuppressor? = null
    private val playback = TurnPlayback()
    private var worker: Thread? = null
    @Volatile private var running = false
    private var muted = false
    private var generation = 0L

    @Synchronized
    fun accepts(frameGeneration: Long) = running && !muted && generation == frameGeneration

    @Synchronized
    fun mute(value: Boolean) {
        if (value == muted) return
        // Stop recording at the source. Keep output and the echo reference alive.
        val mic = checkNotNull(input)
        generation++
        muted = value
        if (value) mic.stop() else {
            mic.startRecording()
            check(mic.recordingState == AudioRecord.RECORDSTATE_RECORDING && hardwareAec)
        }
    }

    override var mode: Int
        get() = manager.mode
        set(value) { manager.mode = value }

    override fun requestFocus(): Boolean {
        val result = if (Build.VERSION.SDK_INT >= 26) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                .setAudioAttributes(attributes).setOnAudioFocusChangeListener(focusListener).build()
            focusRequest = request
            manager.requestAudioFocus(request)
        } else {
            manager.requestAudioFocus(focusListener, AudioManager.STREAM_VOICE_CALL,
                AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
        }
        return result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    }

    override fun abandonFocus() {
        if (Build.VERSION.SDK_INT >= 26) focusRequest?.let { manager.abandonAudioFocusRequest(it) }
        else manager.abandonAudioFocus(focusListener)
    }

    private fun routeName(device: AudioDeviceInfo?): String = when (device?.type) {
        null -> "default"
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "receiver"
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "bluetooth_hfp"
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_BLE_HEADSET -> "headphones"
        else -> "other"
    }

    override fun selectRoute() {
        if (Build.VERSION.SDK_INT >= 31) {
            val available = manager.availableCommunicationDevices
            val current = manager.communicationDevice
            // Do not move a private call from a connected headset onto the speaker.
            val wanted = if (preferSpeaker) "speaker" else "receiver"
            val device = current?.takeIf { routeName(it) in setOf("headphones", "bluetooth_hfp", "other") }
                ?: available.firstOrNull { routeName(it) == wanted }
            if (device != null) check(manager.setCommunicationDevice(device))
        } else {
            speakerBefore = manager.isSpeakerphoneOn
            if (!manager.isBluetoothScoOn && !manager.isWiredHeadsetOn) manager.isSpeakerphoneOn = preferSpeaker
        }
    }

    fun route(): String = runCatching {
        if (Build.VERSION.SDK_INT >= 31) routeName(manager.communicationDevice)
        else routeName(output?.routedDevice)
    }.getOrDefault("default")

    override fun clearRoute() {
        if (Build.VERSION.SDK_INT >= 31) manager.clearCommunicationDevice()
        else speakerBefore?.let { manager.isSpeakerphoneOn = it }
    }

    val hardwareAec: Boolean get() = runCatching { aec?.enabled == true }.getOrDefault(false)

    @SuppressLint("MissingPermission") // Capacitor permission checked before acquiring the lease.
    override fun open(): Boolean {
        if (!AcousticEchoCanceler.isAvailable()) return false
        val monoIn = AudioFormat.CHANNEL_IN_MONO
        val monoOut = AudioFormat.CHANNEL_OUT_MONO
        val pcm = AudioFormat.ENCODING_PCM_16BIT
        val inSize = AudioRecord.getMinBufferSize(INPUT_RATE, monoIn, pcm)
        val outSize = AudioTrack.getMinBufferSize(OUTPUT_RATE, monoOut, pcm)
        check(inSize > 0 && outSize > 0)
        val mic = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, INPUT_RATE,
            monoIn, pcm, maxOf(inSize, FRAME_BYTES * 4))
        input = mic
        check(mic.state == AudioRecord.STATE_INITIALIZED && mic.audioSessionId > 0)
        aec = AcousticEchoCanceler.create(mic.audioSessionId) ?: return false
        aec?.enabled = true
        if (!hardwareAec) return false
        aec?.setEnableStatusListener { _, enabled -> if (!enabled && running) interrupted() }
        runCatching {
            if (NoiseSuppressor.isAvailable()) {
                noise = NoiseSuppressor.create(mic.audioSessionId)
                noise?.enabled = true
            }
        }
        val builder = AudioTrack.Builder().setAudioAttributes(attributes)
            .setAudioFormat(AudioFormat.Builder().setSampleRate(OUTPUT_RATE)
                .setEncoding(pcm).setChannelMask(monoOut).build())
            .setSessionId(mic.audioSessionId).setBufferSizeInBytes(outSize)
            .setTransferMode(AudioTrack.MODE_STREAM)
        if (Build.VERSION.SDK_INT >= 26) builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
        val speaker = builder.build()
        output = speaker
        check(speaker.state == AudioTrack.STATE_INITIALIZED && speaker.audioSessionId == mic.audioSessionId)
        speaker.play()
        mic.startRecording()
        check(mic.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        running = true
        worker = Thread({ processAudio(mic, speaker) }, "OneLiveAudio").also { it.start() }
        return hardwareAec
    }

    /** No blocking platform read/write under the device lock. Release never waits for a full buffer. */
    private fun processAudio(mic: AudioRecord, speaker: AudioTrack) {
        val frame = ByteArray(FRAME_BYTES)
        var offset = 0
        var frameGeneration = 0L
        try {
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
            while (running) {
                synchronized(this) {
                    if (!running) return
                    if (generation != frameGeneration) {
                        offset = 0
                        frameGeneration = generation
                    }
                    if (!muted) {
                        val count = mic.read(frame, offset, frame.size - offset, AudioRecord.READ_NON_BLOCKING)
                        check(count >= 0)
                        offset += count
                    }
                    playback.pump { data, start, size ->
                        speaker.write(data, start, size, AudioTrack.WRITE_NON_BLOCKING)
                    }
                }
                if (offset == frame.size) {
                    capture(frameGeneration, Base64.encodeToString(frame, Base64.NO_WRAP))
                    offset = 0
                }
                Thread.sleep(10)
            }
        } catch (_: Exception) {
            if (running) interrupted()
        } finally {
            frame.fill(0)
        }
    }

    fun enqueue(turnId: String, data: ByteArray) = playback.enqueue(turnId, data)

    @Synchronized
    fun flush(turnId: String) = playback.flush(turnId) {
        val track = checkNotNull(output)
        track.pause()
        track.flush()
        track.play()
    }

    @Synchronized
    override fun close() {
        running = false
        worker?.interrupt()
        worker = null
        runCatching { input?.stop() }
        runCatching { output?.pause() }
        runCatching { output?.flush() }
        runCatching { output?.stop() }
        runCatching { noise?.release() }
        runCatching { aec?.setEnableStatusListener(null) }
        runCatching { aec?.release() }
        runCatching { input?.release() }
        runCatching { output?.release() }
        input = null
        output = null
        aec = null
        noise = null
    }
}

@CapacitorPlugin(name = "HushhLiveAudio", permissions = [
    Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO]),
])
class HushhLiveAudioPlugin : Plugin() {
    private val main = Handler(Looper.getMainLooper())
    private val lifecycle = LiveAudioLifecycle<CommunicationDevice> { id, reason ->
        notifyListeners("liveAudioSessionChanged", state(id, reason))
    }
    private val active get() = lifecycle.active

    private fun state(id: String, reason: String, device: CommunicationDevice? = null) =
        JSObject().apply {
            put("sessionId", id)
            put("active", device != null)
            put("supported", reason != "aec_unavailable")
            put("hardwareAec", device?.hardwareAec == true)
            put("mode", if (device == null) "unsupported" else "voice_communication")
            put("route", device?.route() ?: "default")
            put("reason", reason)
        }

    @Synchronized
    private fun emitCapture(session: LiveSession<CommunicationDevice>, generation: Long, pcm: String) {
        if (session !== active || !session.device.accepts(generation)) return
        notifyListeners("liveAudioPcm", JSObject().apply {
            put("sessionId", session.id)
            put("audioBase64", pcm)
            put("sampleRate", INPUT_RATE)
            put("channels", 1)
        })
    }

    @PluginMethod
    @Synchronized
    fun startLiveAudioSession(call: PluginCall) {
        val id = call.getString("sessionId")
        if (id.isNullOrBlank() || id.length > 128) { call.reject("Invalid audio session."); return }
        if (!lifecycle.foreground) { call.resolve(state(id, "app_inactive")); return }
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.resolve(state(id, "permission_required"))
            return
        }
        active?.let {
            call.resolve(if (it.id == id) state(id, "started", it.device) else state(id, "audio_session_busy"))
            return
        }
        val manager = context.getSystemService(AudioManager::class.java)
        if (manager == null) { call.resolve(state(id, "activation_failed")); return }
        lateinit var session: LiveSession<CommunicationDevice>
        val device = CommunicationDevice(manager, call.getBoolean("preferSpeaker") ?: true,
            interrupted = { main.post { synchronized(this) { lifecycle.stop(session, "interrupted") } } },
            capture = { generation, pcm -> emitCapture(session, generation, pcm) })
        session = LiveSession(id, device)
        val failure = lifecycle.start(session)
        val result = state(id, failure ?: "started", if (failure == null) device else null)
        notifyListeners("liveAudioSessionChanged", result)
        call.resolve(result)
    }

    @PluginMethod
    @Synchronized
    fun stopLiveAudioSession(call: PluginCall) {
        val id = call.getString("sessionId")
        val session = active?.takeIf { it.id == id }
        if (session != null) lifecycle.stop(session, "stopped")
        call.resolve(JSObject().put("released", session != null))
    }

    private fun current(call: PluginCall): LiveSession<CommunicationDevice>? {
        val session = active?.takeIf { it.id == call.getString("sessionId") }
        if (session == null) call.reject("Audio session is no longer active.", "session_inactive")
        return session
    }

    @PluginMethod
    @Synchronized
    fun setMuted(call: PluginCall) {
        val session = current(call) ?: return
        val muted = call.getBoolean("muted")
        if (muted == null) { call.reject("Missing mute state."); return }
        try {
            session.device.mute(muted)
        } catch (_: Exception) {
            lifecycle.stop(session, "interrupted")
            call.reject("Microphone interrupted.")
            return
        }
        call.resolve(JSObject().put("muted", muted))
    }

    @PluginMethod
    @Synchronized
    fun enqueuePlayback(call: PluginCall) {
        val session = current(call) ?: return
        val turn = call.getString("turnId")
        val encoded = call.getString("audioBase64")
        if (turn.isNullOrBlank() || turn.length > 128 || encoded.isNullOrBlank() || encoded.length > 128_000) {
            call.reject("Invalid audio frame.")
            return
        }
        // Raw mono PCM16LE at 24 kHz. A refused frame must never be reported as played.
        val pcm = try { Base64.decode(encoded, Base64.NO_WRAP) }
        catch (_: IllegalArgumentException) { call.reject("Invalid audio frame."); return }
        call.resolve(JSObject().put("accepted", session.device.enqueue(turn, pcm)))
    }

    @PluginMethod
    @Synchronized
    fun flushPlayback(call: PluginCall) {
        val session = current(call) ?: return
        val turn = call.getString("turnId")
        if (turn.isNullOrBlank() || turn.length > 128) { call.reject("Invalid playback turn."); return }
        try {
            session.device.flush(turn)
            call.resolve()
        } catch (_: Exception) {
            lifecycle.stop(session, "interrupted")
            call.reject("Playback interrupted.")
        }
    }

    @Synchronized
    override fun handleOnResume() {
        super.handleOnResume()
        lifecycle.resume()
    }

    @Synchronized
    override fun handleOnPause() {
        lifecycle.pause("app_resigned_active")
        super.handleOnPause()
    }

    @Synchronized
    override fun handleOnDestroy() {
        lifecycle.pause("stopped")
        super.handleOnDestroy()
    }
}
