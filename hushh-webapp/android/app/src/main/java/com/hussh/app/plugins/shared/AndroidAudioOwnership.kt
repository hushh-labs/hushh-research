package com.hussh.app.plugins.shared

/** One microphone owner across the command and live voice plugins, including during teardown. */
object AndroidAudioOwnership {
    enum class Kind { FOREGROUND_VOICE, LIVE_VOICE }

    class Lease internal constructor(val kind: Kind) {
        fun release() = AndroidAudioOwnership.release(this)
    }

    private var current: Lease? = null

    @Synchronized
    fun acquire(kind: Kind): Lease? {
        if (current != null) return null
        return Lease(kind).also { current = it }
    }

    @Synchronized
    private fun release(lease: Lease) {
        // Late cleanup from an earlier capture must not release its successor.
        if (current === lease) current = null
    }
}
