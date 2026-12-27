package com.hussh.app.plugins.shared

import com.hussh.app.plugins.shared.AndroidAudioOwnership.Kind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class AndroidAudioOwnershipTest {
    @Test
    fun bothVoiceModesExcludeEachOtherAndDuplicateStarts() {
        for (kind in Kind.values()) {
            val lease = checkNotNull(AndroidAudioOwnership.acquire(kind))
            try {
                assertEquals(kind, lease.kind)
                for (other in Kind.values()) assertNull(AndroidAudioOwnership.acquire(other))
            } finally {
                lease.release()
            }
        }
    }

    @Test
    fun delayedDuplicateReleaseCannotDropAnotherCaptureOfTheSameKind() {
        val previous = checkNotNull(AndroidAudioOwnership.acquire(Kind.FOREGROUND_VOICE))
        previous.release()
        val next = checkNotNull(AndroidAudioOwnership.acquire(Kind.FOREGROUND_VOICE))
        try {
            previous.release()
            assertNull(AndroidAudioOwnership.acquire(Kind.LIVE_VOICE))
        } finally {
            next.release()
        }
        checkNotNull(AndroidAudioOwnership.acquire(Kind.LIVE_VOICE)).release()
    }

    @Test
    fun concurrentStartsGrantExactlyOneLease() {
        val pool = Executors.newFixedThreadPool(2)
        val start = CountDownLatch(1)
        try {
            val attempts = Kind.values().map { kind ->
                pool.submit<AndroidAudioOwnership.Lease?> {
                    start.await()
                    AndroidAudioOwnership.acquire(kind)
                }
            }
            start.countDown()
            val granted = attempts.mapNotNull { it.get(2, TimeUnit.SECONDS) }
            try {
                assertEquals(1, granted.size)
            } finally {
                granted.forEach { it.release() }
            }
        } finally {
            pool.shutdownNow()
        }
    }
}
