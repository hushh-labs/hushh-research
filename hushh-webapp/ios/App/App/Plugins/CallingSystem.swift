import AVFoundation
import CallKit
import Foundation
import PushKit

/// OS integration lives for the application lifetime, independently of React.
@MainActor
final class CallingSystem: NSObject, CXProviderDelegate, PKPushRegistryDelegate {
    private var provider: CXProvider
    private var controller = CXCallController()
    private let submitTransaction: (@MainActor (CXTransaction) async throws -> Void)?
    private var generation = 0
    private var pendingTransactions: [UUID: Set<UUID>] = [:]
    private var registry: PKPushRegistry?
    private var reported = Set<UUID>()
    var push: (([AnyHashable: Any]) -> Void)?
    var token: ((String?) -> Void)?
    var answer: ((UUID, CXAnswerCallAction) -> Void)?
    var end: ((UUID) -> Void)?
    var mute: ((UUID, Bool) -> Void)?
    var activate: ((AVAudioSession) -> Void)?
    var deactivate: ((AVAudioSession) -> Void)?
    var resetAudio: (() -> Void)?
    var prepareAudio: ((UUID) throws -> Void)?

    init(provider suppliedProvider: CXProvider? = nil,
         submitTransaction: (@MainActor (CXTransaction) async throws -> Void)? = nil) {
        provider = suppliedProvider ?? CallingSystem.makeProvider()
        self.submitTransaction = submitTransaction
        super.init()
        provider.setDelegate(self, queue: .main)
    }
    private static func makeProvider() -> CXProvider {
        let config = CXProviderConfiguration()
        config.supportsVideo = false
        config.maximumCallsPerCallGroup = 1
        config.maximumCallGroups = 1
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = false
        return CXProvider(configuration: config)
    }
    func registerPushes() {
        guard registry == nil else { return }
        let registry = PKPushRegistry(queue: .main)
        registry.delegate = self
        registry.desiredPushTypes = [.voIP]
        self.registry = registry
    }
    func unregisterPushes() { registry?.desiredPushTypes = []; registry = nil }
    func outgoing(_ id: UUID) async throws {
        try await request(CXTransaction(action: CXStartCallAction(call: id, handle: CXHandle(type: .generic, value: "Encrypted voice call"))), callID: id)
        reported.insert(id)
        provider.reportOutgoingCall(with: id, startedConnectingAt: Date())
    }
    func requestAnswer(_ id: UUID) async throws {
        try await request(CXTransaction(action: CXAnswerCallAction(call: id)), callID: id)
    }
    func requestMute(_ id: UUID, muted: Bool) async throws {
        try await request(CXTransaction(action: CXSetMutedCallAction(call: id, muted: muted)), callID: id)
    }
    private func request(_ transaction: CXTransaction, callID: UUID) async throws {
        let epoch = generation
        let request = UUID()
        pendingTransactions[callID, default: []].insert(request)
        defer {
            pendingTransactions[callID]?.remove(request)
            if pendingTransactions[callID]?.isEmpty == true { pendingTransactions.removeValue(forKey: callID) }
        }
        if let submitTransaction { try await submitTransaction(transaction) }
        else { try await controller.request(transaction) }
        guard generation == epoch, pendingTransactions[callID]?.contains(request) == true else { throw CallingError.cancelled }
    }
    func prepareAnswer(_ id: UUID) throws {
        try prepareAudio?(id)
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth])
    }
    func incoming(_ id: UUID, completion: @escaping () -> Void) {
        guard !reported.contains(id) else { completion(); return }
        reported.insert(id)
        let update = CXCallUpdate()
        update.localizedCallerName = "Encrypted voice call"
        update.hasVideo = false
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        let epoch = generation
        provider.reportNewIncomingCall(with: id, update: update) { error in
            Task { @MainActor in
                if self.generation == epoch, error != nil { self.reported.remove(id); self.end?(id) }
                completion()
            }
        }
    }
    func connected(_ id: UUID) { provider.reportOutgoingCall(with: id, connectedAt: Date()) }
    func finish(_ id: UUID, reason: CXCallEndedReason = .remoteEnded) {
        let pending = pendingTransactions.removeValue(forKey: id) != nil
        let known = reported.remove(id) != nil
        guard known || pending else { return }
        provider.reportCall(with: id, endedAt: Date(), reason: reason)
    }
    func providerDidReset(_ provider: CXProvider) {
        guard provider === self.provider else { return }
        generation += 1
        pendingTransactions.removeAll()
        let previous = reported
        reported.removeAll()
        resetAudio?()
        for id in previous { end?(id) }
        // Rebuild only after a genuine reset has retired every old lease and
        // request. Normal calls share one provider for the app lifetime.
        provider.setDelegate(nil, queue: .main)
        provider.invalidate()
        self.provider = CallingSystem.makeProvider()
        controller = CXCallController()
        self.provider.setDelegate(self, queue: .main)
    }
    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        guard provider === self.provider else { action.fail(); return }
        let session = AVAudioSession.sharedInstance()
        do {
            try prepareAudio?(action.callUUID)
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth])
            action.fulfill()
        } catch { action.fail(); end?(action.callUUID) }
    }
    func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        guard provider === self.provider else { action.fail(); return }
        answer?(action.callUUID, action)
    }
    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        guard provider === self.provider else { action.fail(); return }
        end?(action.callUUID); action.fulfill()
    }
    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        guard provider === self.provider else { action.fail(); return }
        mute?(action.callUUID, action.isMuted); action.fulfill()
    }
    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        guard provider === self.provider else { return }
        activate?(audioSession)
    }
    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        guard provider === self.provider else { return }
        deactivate?(audioSession)
    }
    func pushRegistry(_ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType) {
        guard type == .voIP else { return }
        token?(pushCredentials.token.map { String(format: "%02x", $0) }.joined())
    }
    func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) { if type == .voIP { token?(nil) } }
    func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload, for type: PKPushType,
                      completion: @escaping () -> Void) {
        guard type == .voIP else { completion(); return }
        let body = payload.dictionaryPayload
        // Report immediately; never wait for JS, decryption or network admission.
        let validId = (body["callId"] as? String).flatMap(UUID.init(uuidString:))
        let id = validId ?? UUID()
        incoming(id, completion: completion)
        if validId != nil { push?(body) } else { finish(id, reason: .failed) }
    }
}
