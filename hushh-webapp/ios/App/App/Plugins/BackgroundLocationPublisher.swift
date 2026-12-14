import Foundation
import CoreLocation

private final class BackgroundPublishRedirectPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct BackgroundShareGrantNative {
    let grantId: String
    let recipientKeyId: String
    let recipientPublicKeyJwk: [String: Any]
    let expiresAtMs: Double?
    let precision: String?
    let publicationContext: String?

    init(
        grantId: String,
        recipientKeyId: String,
        recipientPublicKeyJwk: [String: Any],
        expiresAtMs: Double? = nil,
        precision: String? = nil,
        publicationContext: String? = nil
    ) {
        self.grantId = grantId
        self.recipientKeyId = recipientKeyId
        self.recipientPublicKeyJwk = recipientPublicKeyJwk
        self.expiresAtMs = expiresAtMs
        self.precision = precision
        self.publicationContext = publicationContext
    }
}

struct BackgroundShareSessionNative {
    let vaultOwnerToken: String
    let backendBaseUrl: String
    let grants: [BackgroundShareGrantNative]
    let minMoveMeters: Double
    let minIntervalMs: Double
    let precision: String
    let publicationContext: String

    init(
        vaultOwnerToken: String,
        backendBaseUrl: String,
        grants: [BackgroundShareGrantNative],
        minMoveMeters: Double,
        minIntervalMs: Double,
        precision: String = "precise",
        publicationContext: String = "foreground_map_visible"
    ) {
        self.vaultOwnerToken = vaultOwnerToken
        self.backendBaseUrl = backendBaseUrl
        self.grants = grants
        self.minMoveMeters = minMoveMeters
        self.minIntervalMs = minIntervalMs
        self.precision = precision
        self.publicationContext = publicationContext
    }
}

/// Owns background publishing: on each CLLocation fix it throttles, encrypts an
/// ECIES envelope per active grant, and POSTs ciphertext to the backend. Runs
/// with no JS alive. A bounded in-memory queue absorbs transient POST failures.
final class BackgroundLocationPublisher {

    // Capacitor calls and URLSession callbacks do not share an executor.
    private let lock = NSRecursiveLock()
    private var generation = UUID()
    private var tasks: [UUID: (grantId: String, task: URLSessionDataTask)] = [:]
    private var refusedGrants = Set<String>()
    private var session: BackgroundShareSessionNative?
    private var lastPublishedAt: Date?
    private var lastPoint: CLLocation?
    private let urlSession: URLSession
    private let onStop: () -> Void

    init(urlSession: URLSession = URLSession(configuration: .ephemeral, delegate: BackgroundPublishRedirectPolicy(), delegateQueue: nil), onStop: @escaping () -> Void = {}) {
        self.urlSession = urlSession
        self.onStop = onStop
    }
    private let iso: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private struct QueuedPost { let grantId: String; let envelope: [String: Any] }
    // Latest-envelope-per-grant queue: overwrites stale ciphertext for the same
    // grant in place so >50-member Circles never drop active grants' newest fix.
    private var pendingOrder: [String] = []
    private var pendingByGrant: [String: QueuedPost] = [:]
    private let maxPendingGrants = 128
    private let maxInFlight = 4
    private var reauthRequired = false
    var needsReauth: Bool {
        lock.lock(); defer { lock.unlock() }
        return reauthRequired
    }

    func start(session: BackgroundShareSessionNative) {
        lock.lock(); defer { lock.unlock() }
        stop(notify: false)
        refusedGrants.removeAll()
        self.session = session
        self.lastPublishedAt = nil
        self.lastPoint = nil
        self.reauthRequired = false
        self.pendingOrder.removeAll()
        self.pendingByGrant.removeAll()
    }

    func stop(notify: Bool = true) {
        lock.lock(); defer { lock.unlock() }
        generation = UUID()
        for entry in tasks.values { entry.task.cancel() }
        tasks.removeAll()
        self.session = nil
        self.pendingOrder.removeAll()
        self.pendingByGrant.removeAll()
        if notify { onStop() }
    }

    var isActive: Bool {
        lock.lock(); defer { lock.unlock() }
        return session != nil
    }

    private func grantIsActive(_ id: String, in session: BackgroundShareSessionNative) -> Bool {
        guard !refusedGrants.contains(id), let grant = session.grants.first(where: { $0.grantId == id }) else { return false }
        return grant.expiresAtMs.map { $0.isFinite && $0 > Date().timeIntervalSince1970 * 1000 } ?? true
    }

    private static func normalizePrecision(_ raw: String?) -> String {
        switch raw {
        case "approximate":
            return "approximate"
        case "city":
            return "city"
        default:
            return "precise"
        }
    }

    private static func normalizePublicationContext(_ raw: String?) -> String {
        switch raw {
        case "private_background":
            return "private_background"
        case "private_foreground":
            return "private_foreground"
        case "foreground_map_visible":
            return "foreground_map_visible"
        default:
            return "foreground_map_visible"
        }
    }

    /// Matches JS `snapToGrid` (`lib/location/coarsen.ts`) bit-for-bit:
    /// deterministic grid snap (no jitter) using round-half-up (`floor(x + 0.5)`).
    static func snapToGrid(_ value: Double, gridDegrees: Double) -> Double {
        guard value.isFinite, gridDegrees > 0 else { return value }
        let snapped = floor(value / gridDegrees + 0.5) * gridDegrees
        return floor(snapped * 1_000_000.0 + 0.5) / 1_000_000.0
    }

    private static func buildPointJSON(
        location: CLLocation,
        capturedAt: String,
        precision: String
    ) -> Data? {
        var latitude = location.coordinate.latitude
        var longitude = location.coordinate.longitude
        let rawAccuracy: Double? = location.horizontalAccuracy >= 0 ? location.horizontalAccuracy : nil
        var accuracy: Any
        if let rawAccuracy {
            accuracy = rawAccuracy
        } else {
            accuracy = NSNull()
        }

        if precision == "approximate" || precision == "city" {
            let grid = precision == "city" ? 0.1 : 0.01
            let minAccuracy = precision == "city" ? 10_000.0 : 1_000.0
            latitude = snapToGrid(latitude, gridDegrees: grid)
            longitude = snapToGrid(longitude, gridDegrees: grid)
            accuracy = max(rawAccuracy ?? 0.0, minAccuracy)
        }

        let pointDict: [String: Any] = [
            "latitude": latitude,
            "longitude": longitude,
            "accuracyM": accuracy,
            "capturedAt": capturedAt,
            "sourcePlatform": "ios",
            "precision": precision
        ]
        return try? JSONSerialization.data(withJSONObject: pointDict)
    }

    func handle(location: CLLocation) {
        lock.lock(); defer { lock.unlock() }
        guard let session = session else { return }
        guard session.grants.contains(where: { grantIsActive($0.grantId, in: session) }) else {
            stop()
            return
        }

        let now = Date()
        if let last = lastPoint {
            let moved = location.distance(from: last)
            let sinceMs = now.timeIntervalSince(lastPublishedAt ?? .distantPast) * 1000
            // Publish only when BOTH moved >= minMoveMeters AND elapsed >= minIntervalMs,
            // matching LocationPublisherBridge.tsx and preventing stationary/1Hz storms.
            if moved < session.minMoveMeters || sinceMs < session.minIntervalMs {
                return
            }
        }
        lastPoint = location
        lastPublishedAt = now

        let capturedAt = iso.string(from: location.timestamp)
        var pointJsonByPrecision: [String: Data] = [:]

        for grant in session.grants where grantIsActive(grant.grantId, in: session) {
            let effectivePrecision = Self.normalizePrecision(grant.precision ?? session.precision)
            let effectiveContext = Self.normalizePublicationContext(
                grant.publicationContext ?? session.publicationContext
            )
            let pointJSON: Data
            if let cached = pointJsonByPrecision[effectivePrecision] {
                pointJSON = cached
            } else if let built = Self.buildPointJSON(
                location: location,
                capturedAt: capturedAt,
                precision: effectivePrecision
            ) {
                pointJsonByPrecision[effectivePrecision] = built
                pointJSON = built
            } else {
                continue
            }
            guard let envelope = try? LocationEnvelopeCrypto.encrypt(
                pointJSON: pointJSON,
                recipientPublicKeyJwk: grant.recipientPublicKeyJwk,
                recipientKeyId: grant.recipientKeyId,
                capturedAt: capturedAt,
                sourcePlatform: "ios",
                precision: effectivePrecision,
                publicationContext: effectiveContext
            ) else { continue }
            post(envelope: envelope, grantId: grant.grantId, session: session)
        }
    }

    private func post(envelope: [String: Any], grantId: String, session: BackgroundShareSessionNative) {
        guard self.session != nil, grantIsActive(grantId, in: session) else { return }
        guard tasks.count < maxInFlight else {
            enqueue(QueuedPost(grantId: grantId, envelope: envelope))
            return
        }
        let requestGeneration = generation
        let requestId = UUID()
        let base = session.backendBaseUrl.hasSuffix("/")
            ? String(session.backendBaseUrl.dropLast())
            : session.backendBaseUrl
        guard
            let encodedGrant = grantId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
            let url = URL(string: "\(base)/api/one/location/grants/\(encodedGrant)/envelopes"),
            let body = try? JSONSerialization.data(withJSONObject: ["envelope": envelope])
        else { return }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("Bearer \(session.vaultOwnerToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body

        let task = urlSession.dataTask(with: request) { [weak self] _, response, error in
            guard let self = self else { return }
            self.lock.lock(); defer { self.lock.unlock() }
            guard self.generation == requestGeneration, self.session != nil else { return }
            self.tasks.removeValue(forKey: requestId)
            guard self.grantIsActive(grantId, in: session) else { return }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if error != nil || status == 0 || status == 429 || status >= 500 {
                self.enqueue(QueuedPost(grantId: grantId, envelope: envelope))
                return
            }
            if status == 401 {
                self.stop()
                self.reauthRequired = true
                return
            }
            if status == 403 || status == 404 || status == 410 {
                self.refusedGrants.insert(grantId)
                self.pendingByGrant.removeValue(forKey: grantId)
                self.pendingOrder.removeAll { $0 == grantId }
                let refusedTasks = self.tasks.filter { $0.value.grantId == grantId }
                for (id, entry) in refusedTasks {
                    entry.task.cancel()
                    self.tasks.removeValue(forKey: id)
                }
                if !session.grants.contains(where: { self.grantIsActive($0.grantId, in: session) }) { self.stop() }
                return
            }
            if (200...299).contains(status) {
                self.drainPending(session: session)
            }
        }
        tasks[requestId] = (grantId, task)
        task.resume()
    }

    private func enqueue(_ item: QueuedPost) {
        if pendingByGrant[item.grantId] == nil {
            pendingOrder.append(item.grantId)
        }
        pendingByGrant[item.grantId] = item
        while pendingOrder.count > maxPendingGrants {
            let evicted = pendingOrder.removeFirst()
            pendingByGrant.removeValue(forKey: evicted)
            NSLog("[BackgroundLocationPublisher] evicted queued grant %@ (cap %d)", evicted, maxPendingGrants)
        }
    }

    private func drainPending(session: BackgroundShareSessionNative) {
        guard !pendingOrder.isEmpty else { return }
        let orderedGrantIds = pendingOrder
        let itemsByGrant = pendingByGrant
        pendingOrder.removeAll()
        pendingByGrant.removeAll()
        for grantId in orderedGrantIds {
            if let item = itemsByGrant[grantId] {
                post(envelope: item.envelope, grantId: item.grantId, session: session)
            }
        }
    }
}
