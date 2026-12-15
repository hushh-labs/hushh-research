package com.hussh.app.plugins.shared

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class HushhSharedHttpClientTest {

    @Test
    fun streamExecutorRunsMoreThanTwoConcurrentTasksImmediatelyWithoutQueueing() {
        val concurrentCount = 6
        val started = CountDownLatch(concurrentCount)
        val release = CountDownLatch(1)
        val finished = CountDownLatch(concurrentCount)

        try {
            repeat(concurrentCount) {
                HushhSharedHttpClient.streamExecutor.execute {
                    started.countDown()
                    try {
                        release.await(5, TimeUnit.SECONDS)
                    } finally {
                        finished.countDown()
                    }
                }
            }
            assertTrue(
                "Expected all $concurrentCount concurrent stream tasks to start immediately without queueing behind 2 core threads",
                started.await(3, TimeUnit.SECONDS),
            )
        } finally {
            release.countDown()
            assertTrue(finished.await(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun streamExecutorRejectsWithAbortPolicyAtCapacityWithoutRunningOnCallerThread() {
        val capacity = HushhSharedHttpClient.MAX_CONCURRENT_STREAMS
        val allOccupied = CountDownLatch(capacity)
        val release = CountDownLatch(1)
        val finished = CountDownLatch(capacity)

        try {
            repeat(capacity) {
                HushhSharedHttpClient.streamExecutor.execute {
                    allOccupied.countDown()
                    try {
                        release.await(5, TimeUnit.SECONDS)
                    } finally {
                        finished.countDown()
                    }
                }
            }
            assertTrue(
                "Expected all $capacity worker slots to become occupied",
                allOccupied.await(3, TimeUnit.SECONDS),
            )

            val executedOverflowTask = AtomicBoolean(false)
            var rejected = false
            try {
                HushhSharedHttpClient.streamExecutor.execute {
                    executedOverflowTask.set(true)
                }
            } catch (_: RejectedExecutionException) {
                rejected = true
            }

            assertTrue("Expected RejectedExecutionException under AbortPolicy when all $capacity stream threads are busy", rejected)
            assertFalse("Overflow task must never execute synchronously on the caller thread", executedOverflowTask.get())
        } finally {
            release.countDown()
            assertTrue(finished.await(5, TimeUnit.SECONDS))
        }
    }
}
