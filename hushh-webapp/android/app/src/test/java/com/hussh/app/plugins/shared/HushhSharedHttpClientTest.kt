package com.hussh.app.plugins.shared

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class HushhSharedHttpClientTest {

    @Test
    fun sharedStreamExecutorUsesBoundedSynchronousQueueWithAbortPolicy() {
        val executor = HushhSharedHttpClient.streamExecutor as ThreadPoolExecutor
        assertEquals(HushhSharedHttpClient.MAX_CONCURRENT_STREAMS, executor.corePoolSize)
        assertEquals(HushhSharedHttpClient.MAX_CONCURRENT_STREAMS, executor.maximumPoolSize)
        assertTrue(executor.allowsCoreThreadTimeOut())
        assertTrue(executor.queue is SynchronousQueue<*>)
        assertTrue(executor.rejectedExecutionHandler is ThreadPoolExecutor.AbortPolicy)
    }

    @Test
    fun streamExecutorRunsMoreThanTwoConcurrentTasksImmediatelyWithoutQueueing() {
        val executor = HushhSharedHttpClient.createStreamExecutor()
        val concurrentCount = 6
        val started = CountDownLatch(concurrentCount)
        val release = CountDownLatch(1)
        val finished = CountDownLatch(concurrentCount)

        try {
            repeat(concurrentCount) {
                executor.execute {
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
            executor.shutdownNow()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun streamExecutorRejectsWithAbortPolicyAtCapacityWithoutRunningOnCallerThread() {
        val executor = HushhSharedHttpClient.createStreamExecutor()
        val capacity = HushhSharedHttpClient.MAX_CONCURRENT_STREAMS
        val allOccupied = CountDownLatch(capacity)
        val release = CountDownLatch(1)
        val finished = CountDownLatch(capacity)

        try {
            repeat(capacity) {
                executor.execute {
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
                executor.execute {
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
            executor.shutdownNow()
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
        }
    }
}
