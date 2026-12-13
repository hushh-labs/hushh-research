package com.hussh.app.plugins.HushhLocation

import org.junit.Assert.*
import org.junit.Test

class BackgroundPublishQueueTest {
    @Test fun expiryIsRecheckedBeforeRetry() {
        var time = 10L
        val queue = BackgroundPublishQueue { time }
        queue.offer(BackgroundPublishQueue.Item("grant", 11, "ciphertext"))
        time = 11
        assertNull(queue.next())
    }
    @Test fun revocationRemovesQueuedAndFutureWrites() {
        val queue = BackgroundPublishQueue { 1 }
        val item = BackgroundPublishQueue.Item("grant", null, "ciphertext")
        queue.offer(item)
        queue.refuse("grant")
        queue.offer(item)
        assertNull(queue.next())
        assertFalse(queue.active(item))
    }
    @Test fun newSessionCannotReplayPreviousOwnerQueue() {
        val queue = BackgroundPublishQueue { 1 }
        val oldGeneration = queue.generation
        queue.offer(BackgroundPublishQueue.Item("old-owner", null, "ciphertext"))
        queue.reset()
        assertNotEquals(oldGeneration, queue.generation)
        assertNull(queue.next())
    }
    @Test fun offlineQueueCoalescesLatestCiphertextPerGrantAndPreservesLargeCircles() {
        val queue = BackgroundPublishQueue { 1 }
        repeat(100) { queue.offer(BackgroundPublishQueue.Item("grant", null, "$it")) }
        assertEquals(1, queue.size)
        assertEquals("99", queue.next()?.body)
        assertNull(queue.next())

        repeat(100) { queue.offer(BackgroundPublishQueue.Item("grant-$it", null, "payload-$it")) }
        assertEquals(100, queue.size)
        assertEquals("payload-0", queue.next()?.body)
    }
    @Test fun gpsVsNetworkArbitratorRejectsCoarseJitterAndAcceptsFreshFixes() {
        // Coarse 300 m Network fix 3 s after a 6 m GPS fix must be rejected.
        assertFalse(
            LocationFixArbitrator.isBetterFix(
                candidateTimeMs = 103_000L,
                candidateAccuracyM = 300f,
                candidateProvider = "network",
                currentTimeMs = 100_000L,
                currentAccuracyM = 6f,
                currentProvider = "gps"
            )
        )
        // Fresh Network fix after >15 s without GPS must be accepted.
        assertTrue(
            LocationFixArbitrator.isBetterFix(
                candidateTimeMs = 120_000L,
                candidateAccuracyM = 80f,
                candidateProvider = "network",
                currentTimeMs = 100_000L,
                currentAccuracyM = 6f,
                currentProvider = "gps"
            )
        )
        // More accurate GPS fix arriving slightly earlier/same time wins immediately.
        assertTrue(
            LocationFixArbitrator.isBetterFix(
                candidateTimeMs = 100_500L,
                candidateAccuracyM = 4f,
                candidateProvider = "gps",
                currentTimeMs = 101_000L,
                currentAccuracyM = 35f,
                currentProvider = "network"
            )
        )
    }
}
