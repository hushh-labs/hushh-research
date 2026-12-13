package com.hussh.app.plugins.HushhLocation

/**
 * Ciphertext-only latest-envelope-per-grant queue.
 *
 * Replaces older queued fixes for the same grant in place so >50-member Circles
 * never evict active grants' latest coordinates while preserving FIFO fairness
 * across distinct grants. Caller serializes access with the publisher lock.
 */
internal class BackgroundPublishQueue(
    private val now: () -> Long = System::currentTimeMillis,
    private val maxGrants: Int = 128
) {
    data class Item(val grantId: String, val expiresAtMs: Long?, val body: String)
    private val pendingByGrant = LinkedHashMap<String, Item>()
    private val refused = mutableSetOf<String>()
    var generation = 0L
        private set
    val size get() = pendingByGrant.size

    fun reset() { generation++; pendingByGrant.clear(); refused.clear() }
    fun active(item: Item) = item.grantId !in refused && (item.expiresAtMs == null || item.expiresAtMs > now())
    fun offer(item: Item) {
        if (!active(item)) return
        if (item.grantId !in pendingByGrant && pendingByGrant.size >= maxGrants) {
            val oldestKey = pendingByGrant.entries.firstOrNull()?.key
            if (oldestKey != null) pendingByGrant.remove(oldestKey)
        }
        pendingByGrant[item.grantId] = item
    }
    fun next(): Item? {
        val iterator = pendingByGrant.entries.iterator()
        while (iterator.hasNext()) {
            val item = iterator.next().value
            iterator.remove()
            if (active(item)) return item
        }
        return null
    }
    fun refuse(grantId: String) { refused.add(grantId); pendingByGrant.remove(grantId) }
}
