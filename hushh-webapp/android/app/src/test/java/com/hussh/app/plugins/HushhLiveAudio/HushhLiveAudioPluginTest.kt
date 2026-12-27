package com.hussh.app.plugins.HushhLiveAudio

import com.hussh.app.plugins.shared.AndroidAudioOwnership
import com.hussh.app.plugins.shared.AndroidAudioOwnership.Kind
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HushhLiveAudioPluginTest {
    private enum class Failure { ROUTE, OPEN, CLOSE }

    private class Device(
        initialMode: Int = 0,
        val focusGranted: Boolean = true,
        val aecAvailable: Boolean = true,
        val failure: Failure? = null,
    ) : LiveAudioDevice {
        val modes = mutableListOf<Int>()
        override var mode = initialMode
            set(value) {
                modes.add(value)
                field = value
            }
        var focusRequests = 0
        var focusReleases = 0
        var selections = 0
        var clears = 0
        var opens = 0
        var closes = 0

        override fun requestFocus(): Boolean {
            focusRequests++
            return focusGranted
        }

        override fun selectRoute() {
            selections++
            if (failure == Failure.ROUTE) error("Route unavailable")
        }

        override fun open(): Boolean {
            opens++
            if (failure == Failure.OPEN) error("Track initialization failed")
            return aecAvailable
        }

        override fun close() {
            closes++
            if (failure == Failure.CLOSE) error("Recorder stop failed")
        }

        override fun clearRoute() { clears++ }
        override fun abandonFocus() { focusReleases++ }
    }

    private fun assertMicrophoneFree() {
        val command = AndroidAudioOwnership.acquire(Kind.FOREGROUND_VOICE)
        assertNotNull(command)
        command?.release()
    }

    private fun assertMicrophoneBusy() {
        val competing = AndroidAudioOwnership.acquire(Kind.FOREGROUND_VOICE)
        competing?.release()
        assertNull(competing)
    }

    @Test
    fun stoppingTheLiveLeaseRestoresTheSavedModeAndReleasesOnlyOnce() {
        for (original in listOf(0, 2)) {
            val device = Device(initialMode = original)
            val lease = LiveAudioLease(device)
            try {
                assertNull(lease.start())
                assertEquals(3, device.mode)
                assertEquals(1, device.focusRequests)
                assertEquals(1, device.selections)
                assertEquals(1, device.opens)
                assertMicrophoneBusy()
            } finally {
                lease.stop()
            }
            lease.stop()
            assertEquals(original, device.mode)
            assertEquals(1, device.closes)
            assertEquals(1, device.clears)
            assertEquals(1, device.focusReleases)
            assertMicrophoneFree()
        }
    }

    @Test
    fun pauseRestoresNormalModeAndLateFocusLossCannotStopAReplacementSession() {
        val events = mutableListOf<Pair<String, String>>()
        val host = LiveAudioLifecycle<Device> { id, reason -> events.add(id to reason) }
        val first = LiveSession("same", Device())
        val next = LiveSession("same", Device())
        try {
            assertNull(host.start(first))
            host.pause("app_resigned_active")
            assertEquals(0, first.device.mode)
            assertEquals(1, first.device.closes)
            assertMicrophoneFree()
            assertEquals("app_inactive", host.start(next))
            assertEquals(0, next.device.focusRequests)
            host.resume()
            assertNull(host.start(next))
            host.stop(first, "interrupted")
            assertTrue(host.active === next)
            assertEquals(3, next.device.mode)
            host.stop(next, "interrupted")
            assertEquals(0, next.device.mode)
            assertMicrophoneFree()
            host.pause("stopped")
            assertEquals(listOf("same" to "app_resigned_active", "same" to "interrupted"), events)
        } finally {
            host.pause("stopped")
        }
    }

    @Test
    fun commandRecordingRefusesLiveAudioBeforeFocusOrRouting() {
        val command = checkNotNull(AndroidAudioOwnership.acquire(Kind.FOREGROUND_VOICE))
        val device = Device()
        val lease = LiveAudioLease(device)
        try {
            assertEquals("audio_session_busy", lease.start())
            lease.stop()
            assertMicrophoneBusy()
            assertEquals(0, device.focusRequests)
            assertTrue(device.modes.isEmpty())
            assertEquals(0, device.selections)
            assertEquals(0, device.opens)
        } finally {
            lease.stop()
            command.release()
        }
    }

    @Test
    fun deniedFocusLeavesTheAudioPathUntouchedAndReleasesOwnership() {
        val device = Device(focusGranted = false)
        val lease = LiveAudioLease(device)
        try {
            assertEquals("activation_failed", lease.start())
            assertEquals(1, device.focusRequests)
            assertTrue(device.modes.isEmpty())
            assertEquals(0, device.selections)
            assertEquals(0, device.opens)
            assertMicrophoneFree()
        } finally {
            lease.stop()
        }
    }

    @Test
    fun missingAecReturnsTheMicrophoneForFallbackBeforeResolving() {
        val device = Device(aecAvailable = false)
        val lease = LiveAudioLease(device)
        try {
            assertEquals("aec_unavailable", lease.start())
            assertEquals(1, device.opens)
            assertEquals(1, device.closes)
            assertEquals(1, device.clears)
            assertEquals(0, device.mode)
            assertEquals(1, device.focusReleases)
            assertMicrophoneFree()
        } finally {
            lease.stop()
        }
    }

    @Test
    fun routeOpenAndCloseExceptionsCannotStrandTheModeFocusOrLease() {
        for (failure in Failure.values()) {
            val device = Device(failure = failure)
            val lease = LiveAudioLease(device)
            try {
                if (failure == Failure.CLOSE) {
                    assertNull(lease.start())
                    lease.stop()
                } else {
                    assertEquals("activation_failed", lease.start())
                }
                assertEquals(0, device.mode)
                assertEquals(1, device.clears)
                assertEquals(1, device.focusReleases)
                if (failure != Failure.ROUTE) assertEquals(1, device.closes)
                assertMicrophoneFree()
            } finally {
                lease.stop()
            }
        }
    }

    @Test
    fun partialAndZeroWritesRetainExactlyTheUnplayedSamples() {
        val playback = TurnPlayback()
        val pcm = byteArrayOf(1, 2, 3, 4, 5, 6)
        assertTrue(playback.enqueue("turn", pcm))
        assertTrue(playback.pump { _, _, _ -> 2 })
        assertFalse(playback.pump { _, _, _ -> 0 })
        assertTrue(playback.pump { bytes, offset, size ->
            assertArrayEquals(byteArrayOf(3, 4, 5, 6), bytes.copyOfRange(offset, offset + size))
            size
        })
        assertFalse(playback.pump { _, _, _ -> error("Unexpected replay") })
    }

    @Test
    fun flushFencesThroughTheNamedTurnAndPreservesNewerPlayback() {
        val playback = TurnPlayback()
        // Deliberately different from lexical order.
        val old = byteArrayOf(1, 2, 3, 4)
        val next = byteArrayOf(5, 6)
        assertTrue(playback.enqueue("z", old))
        assertTrue(playback.pump { _, _, _ -> 2 })
        assertTrue(playback.enqueue("m", old))
        assertTrue(playback.enqueue("a", next))
        // A delayed frame of the older turn can arrive behind the new one.
        assertTrue(playback.enqueue("z", old))
        var resets = 0
        playback.flush("m") { resets++ }
        playback.flush("z") { resets++ }
        assertEquals(1, resets)
        assertFalse(playback.enqueue("z", old))
        assertFalse(playback.enqueue("m", old))
        assertTrue(playback.pump { bytes, offset, size ->
            assertArrayEquals(next, bytes.copyOfRange(offset, offset + size))
            size
        })
        assertFalse(playback.pump { _, _, _ -> error("Fenced audio replayed") })
    }

    @Test
    fun interruptBeforeFirstPacketFencesLateAudioEvenIfTheTrackResetFails() {
        val playback = TurnPlayback()
        val result = runCatching { playback.flush("cut") { error("Track disconnected") } }
        assertTrue(result.isFailure)
        assertFalse(playback.enqueue("cut", byteArrayOf(1, 2)))
        assertTrue(playback.enqueue("next", byteArrayOf(3, 4)))
    }

    @Test
    fun playbackBudgetRejectsOversizedOrExcessDataAndRecoversAfterFlush() {
        val playback = TurnPlayback()
        assertFalse(playback.enqueue("turn", ByteArray(1024 * 1024)))
        assertFalse(playback.enqueue("turn", byteArrayOf(1)))
        assertFalse(playback.pump { _, _, _ -> error("Invalid audio reached the track") })
        val frame = ByteArray(960)
        repeat(100) { assertTrue(playback.enqueue("turn", frame)) }
        assertFalse(playback.enqueue("turn", byteArrayOf(1, 2)))
        assertTrue(playback.pump { _, _, _ -> 2 })
        assertTrue(playback.enqueue("turn", byteArrayOf(1, 2)))
        playback.flush("turn") {}
        repeat(100) { assertTrue(playback.enqueue("next", frame)) }
        assertFalse(playback.enqueue("next", frame))
    }
}
