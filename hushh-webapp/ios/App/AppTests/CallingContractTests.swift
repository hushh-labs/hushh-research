import XCTest
import CallKit
import AVFoundation
@testable import App

@MainActor
private final class DeferredWebMedia: NativeWebMediaTarget {
    var captureStops = 0
    var playbackSuspended = false
    var pending: [(Bool, @MainActor () -> Void)] = []

    func stopForegroundCapture() { captureStops += 1 }
    func setForegroundPlaybackSuspended(_ suspended: Bool, completion: @escaping @MainActor () -> Void) {
        pending.append((suspended, completion))
    }
    func complete(_ index: Int = 0) {
        let (suspended, completion) = pending.remove(at: index)
        playbackSuspended = suspended
        completion()
    }
}

@MainActor
private final class ObservedCallingAudio: CallingAudioSessionAdapter {
    var preparations = 0
    var activations = 0
    var deactivations = 0
    var enabled = false
    func prepare() { preparations += 1; enabled = false }
    func setEnabled(_ enabled: Bool) { self.enabled = enabled }
    func didActivate(_ session: AVAudioSession) { activations += 1 }
    func didDeactivate(_ session: AVAudioSession) { deactivations += 1 }
}

final class CallingContractTests: XCTestCase {
    @MainActor
    func testSDKActivationOnlyAttachesToCurrentOwnerAndBalancesBeforeHandoff() throws {
        let audio = ObservedCallingAudio()
        let media = CallingMedia(audio: audio)
        let voice = NSObject()
        let session = AVAudioSession.sharedInstance()
        defer { media.stop(); NativeAudioOwnership.release(voice) }
        XCTAssertTrue(NativeAudioOwnership.claim(voice))
        media.audioActivated(session)
        media.audioDeactivated(session)
        XCTAssertEqual(audio.activations, 0)
        XCTAssertEqual(audio.deactivations, 0, "A CallKit event cannot touch the foreground voice owner's SDK state.")
        NativeAudioOwnership.release(voice)
        media.audioActivated(session)
        XCTAssertEqual(audio.activations, 0, "An event before reservation records OS state without opening WebRTC.")
        let id = UUID()
        let first = try media.reserve(callID: id)
        XCTAssertEqual(audio.activations, 1)
        XCTAssertFalse(audio.enabled)
        XCTAssertEqual(try media.reserve(callID: id), first)
        media.audioActivated(session)
        XCTAssertEqual(audio.activations, 1, "Duplicate activation must not increment WebRTC's activation counter.")
        media.stop()
        XCTAssertEqual(audio.deactivations, 1)
        XCTAssertFalse(audio.enabled)
        XCTAssertTrue(NativeAudioOwnership.claim(voice))
        media.audioDeactivated(session)
        XCTAssertEqual(audio.deactivations, 1, "A late OS event must not decrement a detached SDK registration.")
        NativeAudioOwnership.release(voice)
        media.audioActivated(session)
        let next = try media.reserve(callID: id)
        XCTAssertNotEqual(next, first)
        XCTAssertEqual(audio.activations, 2)
        media.audioReset()
        XCTAssertEqual(audio.deactivations, 2)
        let afterReset = try media.reserve(callID: id)
        XCTAssertNotEqual(afterReset, next)
        XCTAssertEqual(audio.activations, 2, "Reset requires a new real OS activation before SDK reattachment.")
    }
    @MainActor
    func testProviderResetRetiresReservedCallBeforeStartTransactionReturns() async throws {
        try await verifyPreReportCancellation(reset: true)
    }
    @MainActor
    func testLocalHangupRetiresReservedCallBeforeStartTransactionReturns() async throws {
        try await verifyPreReportCancellation(reset: false)
    }
    @MainActor
    private func verifyPreReportCancellation(reset: Bool) async throws {
        let provider = CXProvider(configuration: CXProviderConfiguration())
        let requested = expectation(description: "Start transaction is pending before reporting")
        var completion: CheckedContinuation<Void, Error>?
        let system = CallingSystem(provider: provider, submitTransaction: { _ in
            try Task.checkCancellation()
            try await withCheckedThrowingContinuation { continuation in
                completion = continuation
                requested.fulfill()
            }
        })
        let coordinator = CallingCoordinator(system: system)
        defer { coordinator.media.stop(); provider.invalidate() }
        let id = UUID()
        let lease = try coordinator.media.reserve(callID: id)
        coordinator.mediaLease = lease
        coordinator.call = ["id": id.uuidString.lowercased(), "state": "preparing", "isCaller": true]
        let epoch = coordinator.generation
        let pending = Task { try await system.outgoing(id) }
        await fulfillment(of: [requested], timeout: 30)
        guard let completion else { pending.cancel(); XCTFail("Start transaction was not submitted."); return }
        if reset { system.providerDidReset(provider) } else { coordinator.end(userInitiated: true) }
        XCTAssertGreaterThan(coordinator.generation, epoch)
        XCTAssertNil(coordinator.call)
        XCTAssertNil(coordinator.mediaLease)
        completion.resume()
        do { try await pending.value; XCTFail("A pre-reset transaction must not report or revive the call.") }
        catch { /* The captured provider episode was retired. */ }
        let replacement = try coordinator.media.reserve(callID: id)
        XCTAssertNotEqual(replacement, lease, "Reset must invalidate even an unreported reserved lease.")
        if reset {
            system.provider(provider, didActivate: AVAudioSession.sharedInstance())
            XCTAssertFalse(NativeAudioOwnership.allowsCallKitAudio(for: coordinator.media),
                           "The retired provider cannot activate its replacement's media lease.")
        }
    }
    @MainActor
    func testNativeLifecycleStopsCaptureWithoutRestoringItAndFencesLateWebKitCompletion() {
        var active = false
        let lifecycle = NativeWebMediaLifecycle(isAppActive: { active })
        let web = DeferredWebMedia()
        lifecycle.attach(web)
        XCTAssertEqual(web.captureStops, 1, "A bridge loaded while inactive must not retain capture.")
        active = true
        lifecycle.resumePlayback()
        web.complete(1)
        XCTAssertFalse(web.playbackSuspended)
        web.complete() // The old inactive request completes after foreground resume.
        web.complete() // Reconcile against the latest lifecycle, not its captured state.
        XCTAssertFalse(web.playbackSuspended)
        XCTAssertEqual(web.captureStops, 1, "Foreground must never restore microphone or camera capture.")

        active = false
        lifecycle.resumePlayback() // A premature scene callback cannot allow playback.
        web.complete()
        XCTAssertTrue(web.playbackSuspended)
        XCTAssertEqual(web.captureStops, 2)
    }

    @MainActor
    func testRetiredWebViewCompletionCannotChangeReplacementHost() {
        var active = true
        let lifecycle = NativeWebMediaLifecycle(isAppActive: { active })
        let previous = DeferredWebMedia(), replacement = DeferredWebMedia()
        lifecycle.attach(previous)
        active = false
        lifecycle.attach(replacement)
        previous.complete(1) // Retirement suspends before the old resume completes.
        previous.complete() // A delayed resume on the old host must be undone there.
        previous.complete()
        XCTAssertTrue(previous.playbackSuspended)
        XCTAssertEqual(replacement.pending.count, 1)
        replacement.complete()
        XCTAssertTrue(replacement.playbackSuspended)
    }

    func testCallKitAudioRequiresExactTypedActivatedOwnerAndFreshClaim() {
        let call = NSObject(), voice = NSObject()
        defer { NativeAudioOwnership.release(call); NativeAudioOwnership.release(voice) }
        XCTAssertTrue(NativeAudioOwnership.claim(voice))
        XCTAssertFalse(NativeAudioOwnership.claim(voice, kind: .callKit), "A foreground lease cannot upgrade itself.")
        XCTAssertFalse(NativeAudioOwnership.setCallKitActivated(true, for: voice))
        NativeAudioOwnership.release(voice)
        XCTAssertTrue(NativeAudioOwnership.claim(call, kind: .callKit))
        XCTAssertFalse(NativeAudioOwnership.allowsCallKitAudio(for: call))
        XCTAssertFalse(NativeAudioOwnership.setCallKitActivated(true, for: voice))
        XCTAssertTrue(NativeAudioOwnership.setCallKitActivated(true, for: call))
        XCTAssertTrue(NativeAudioOwnership.allowsCallKitAudio(for: call))
        NativeAudioOwnership.release(voice)
        XCTAssertTrue(NativeAudioOwnership.allowsCallKitAudio(for: call))
        NativeAudioOwnership.release(call)
        XCTAssertFalse(NativeAudioOwnership.setCallKitActivated(true, for: call))
        XCTAssertTrue(NativeAudioOwnership.claim(call, kind: .callKit))
        XCTAssertFalse(NativeAudioOwnership.allowsCallKitAudio(for: call), "Replacement calls require fresh OS activation.")
    }

    func testCanonicalAccountAdmissionRejectsMalformedOrRetiredIdentityBindings() throws {
        let owner = "acct_" + String(repeating: "a", count: 32)
        let admitted: [String: Any] = ["active": true, "firebase_uid": "firebase-alice",
                                      "owner_id": owner, "account_generation": 1]
        XCTAssertEqual(try CallingWire.accountPrincipal(admitted, firebaseUid: "firebase-alice"),
                       CallingAccountPrincipal(firebaseUid: "firebase-alice", ownerId: owner, accountGeneration: 1))
        XCTAssertThrowsError(try CallingWire.accountPrincipal(admitted, firebaseUid: "firebase-bob"))
        let invalid: [(String, Any)] = [("active", 1), ("active", false), ("active", "true"),
            ("owner_id", " " + owner), ("owner_id", "firebase-alice"),
            ("account_generation", true), ("account_generation", -1),
            ("account_generation", 1.5), ("account_generation", 9_007_199_254_740_992.0)]
        for (key, value) in invalid {
            var payload = admitted; payload[key] = value
            XCTAssertThrowsError(try CallingWire.accountPrincipal(payload, firebaseUid: "firebase-alice"), key)
        }
        let legacy: [String: Any] = ["active": true, "firebase_uid": "firebase-alice",
                                    "owner_id": "firebase-alice", "account_generation": 0]
        XCTAssertEqual(try CallingWire.accountPrincipal(legacy, firebaseUid: "firebase-alice").ownerId, "firebase-alice")
    }
    func testColdRecoveryEndsOnlyTheInstallationThatLostItsTransport() {
        let caller: [String: Any] = ["state": "active", "isCaller": true, "callerDeviceId": "local", "calleeDeviceId": "peer"]
        XCTAssertTrue(CallingRecovery.ownsOrphan(caller, device: "local"))
        XCTAssertFalse(CallingRecovery.ownsOrphan(caller, device: "peer"))
        XCTAssertTrue(CallingRecovery.ownsOrphan(["state": "connecting", "isCaller": false, "calleeDeviceId": "local"], device: "local"))
        XCTAssertFalse(CallingRecovery.ownsOrphan(["state": "ringing", "isCaller": false, "calleeDeviceId": NSNull()], device: "local"))
        XCTAssertFalse(CallingRecovery.ownsOrphan(["state": "ended", "isCaller": true, "callerDeviceId": "local"], device: "local"))
    }
    func testNewCallDropsPriorMuteAndVerificationAndHonorsOSActivation() {
        let first = CallingMediaLease(callID: UUID(), generation: UUID())
        let second = CallingMediaLease(callID: UUID(), generation: UUID())
        var gate = CallingAudioGate()
        gate.begin(first, osActivated: true)
        gate.verify(first)
        gate.setMuted(true, lease: first)
        XCTAssertTrue(gate.enabled)
        XCTAssertFalse(gate.microphoneEnabled)
        gate.begin(second, osActivated: false)
        XCTAssertFalse(gate.enabled)
        gate.verify(second)
        XCTAssertFalse(gate.enabled)
        gate.activated = true
        XCTAssertTrue(gate.microphoneEnabled)
        gate.activated = false
        XCTAssertFalse(gate.microphoneEnabled)
    }
    func testProviderActivationCannotTransferVerificationOrMuteAcrossMediaLeases() {
        let first = CallingMediaLease(callID: UUID(), generation: UUID())
        let replacement = CallingMediaLease(callID: first.callID, generation: UUID())
        var gate = CallingAudioGate()
        gate.begin(first, osActivated: true)
        gate.verify(first)
        XCTAssertTrue(gate.microphoneEnabled)
        // OS activation is provider-global and can span a rapid call transition.
        // The replacement still needs its own peer verification and mute intent.
        gate.begin(replacement, osActivated: true)
        gate.verify(first)
        gate.setMuted(true, lease: first)
        XCTAssertFalse(gate.enabled)
        XCTAssertFalse(gate.muted)
        gate.verify(replacement)
        XCTAssertTrue(gate.microphoneEnabled)
        gate.activated = false
        XCTAssertFalse(gate.enabled, "Real OS deactivation disables the current lease globally.")
        gate = CallingAudioGate()
        gate.activated = true
        gate.verify(replacement)
        XCTAssertFalse(gate.enabled, "Activation without a live lease cannot enable audio.")
    }
    func testAudioOwnersCannotDeactivateAnotherCapture() {
        let voice = NSObject(), call = NSObject()
        XCTAssertTrue(NativeAudioOwnership.claim(voice))
        XCTAssertFalse(NativeAudioOwnership.claim(call))
        NativeAudioOwnership.release(call)
        XCTAssertFalse(NativeAudioOwnership.claim(call))
        NativeAudioOwnership.release(voice)
        XCTAssertTrue(NativeAudioOwnership.claim(call))
        NativeAudioOwnership.release(call)
    }

    func testLiveVoiceAudioSessionLeaseIsolationAndLifecycle() throws {
        final class MockLiveAdapter: LiveVoiceAudioSessionAdapter {
            var activations: [Bool] = []
            var deactivations: [Bool] = []
            var nextError: Error?
            var nextRoute: OneVoiceLiveAudioRoute = .speaker

            func activateVoiceChat(preferSpeaker: Bool) throws -> OneVoiceLiveAudioRoute {
                activations.append(preferSpeaker)
                if let error = nextError {
                    nextError = nil
                    throw error
                }
                return nextRoute
            }

            func deactivateVoiceChat(notifyOthers: Bool) {
                deactivations.append(notifyOthers)
            }
        }

        let adapter = MockLiveAdapter()
        let lease = OneVoiceLiveAudioSessionLease(sessionID: "live-1", adapter: adapter)
        let call = NSObject()
        let command = NSObject()
        defer {
            lease.stop(notifyOthers: false)
            NativeAudioOwnership.release(call)
            NativeAudioOwnership.release(command)
        }

        // Cannot steal an active CallKit audio session.
        XCTAssertTrue(NativeAudioOwnership.claim(call, kind: .callKit))
        XCTAssertThrowsError(try lease.start(preferSpeaker: true)) { error in
            XCTAssertEqual(error as? OneVoiceLiveAudioSessionLease.LeaseError, .audioSessionBusy)
        }
        XCTAssertTrue(adapter.activations.isEmpty)
        XCTAssertFalse(lease.isActive)
        NativeAudioOwnership.release(call)

        // Cannot steal an active one-shot command capture session.
        XCTAssertTrue(NativeAudioOwnership.claim(command, kind: .foregroundVoice))
        XCTAssertThrowsError(try lease.start(preferSpeaker: true)) { error in
            XCTAssertEqual(error as? OneVoiceLiveAudioSessionLease.LeaseError, .audioSessionBusy)
        }
        XCTAssertTrue(adapter.activations.isEmpty)
        NativeAudioOwnership.release(command)

        // Activation failure releases ownership cleanly so callers can fall back.
        adapter.nextError = NSError(domain: "AudioTest", code: 1)
        XCTAssertThrowsError(try lease.start(preferSpeaker: true))
        XCTAssertFalse(lease.isActive)
        XCTAssertNil(NativeAudioOwnership.currentKind)

        // Successful start claims .liveVoice and blocks CallKit & one-shot capture.
        let route = try lease.start(preferSpeaker: true)
        XCTAssertEqual(route, .speaker)
        XCTAssertTrue(lease.isActive)
        XCTAssertEqual(NativeAudioOwnership.currentKind, .liveVoice)
        XCTAssertFalse(NativeAudioOwnership.claim(call, kind: .callKit))
        XCTAssertFalse(NativeAudioOwnership.claim(command, kind: .foregroundVoice))

        // Idempotent re-start for the same speaker preference does not reactivate.
        let again = try lease.start(preferSpeaker: true)
        XCTAssertEqual(again, .speaker)
        XCTAssertEqual(adapter.activations, [true, true])

        // Interruption teardown does not notify others; explicit stop does.
        lease.stop(notifyOthers: false)
        XCTAssertFalse(lease.isActive)
        XCTAssertNil(NativeAudioOwnership.currentKind)
        XCTAssertEqual(adapter.deactivations, [false])

        adapter.nextRoute = .bluetoothHFP
        let btRoute = try lease.start(preferSpeaker: true)
        XCTAssertEqual(btRoute, .bluetoothHFP)
        lease.stop(notifyOthers: true)
        XCTAssertEqual(adapter.deactivations, [false, true])
        XCTAssertTrue(NativeAudioOwnership.claim(call, kind: .callKit))
        NativeAudioOwnership.release(call)
    }
    func testRejectsHostCandidatesAndWrongDescriptionKinds() throws {
        let fingerprint = Array(repeating: "AB", count: 32).joined(separator: ":")
        let base = "v=0\r\na=fingerprint:sha-256 \(fingerprint)\r\n"
        XCTAssertThrowsError(try CallingWire.validateDescription(["type": "offer", "sdp": base + "a=candidate:1 1 udp 1 192.0.2.1 5 typ host\r\n"], kind: "offer"))
        XCTAssertThrowsError(try CallingWire.validateDescription(["type": "answer", "sdp": base], kind: "offer"))
        XCTAssertThrowsError(try CallingWire.validateDescription(["type": "offer", "sdp": "v=0"], kind: "offer"))
    }
    func testSecurityCodeChangesForEitherEndpointKey() throws {
        let local = ["userId": "alice", "deviceId": "a", "keyId": "1", "publicKey": "local", "signingKey": "signing-a"]
        var peer = ["userId": "bob", "deviceId": "b", "keyId": "2", "publicKey": "peer", "signingKey": "signing-b"]
        let original = try CallingWire.pairFingerprint(local, peer)
        XCTAssertEqual(original, try CallingWire.pairFingerprint(peer, local))
        peer["publicKey"] = "replacement"
        XCTAssertNotEqual(original, try CallingWire.pairFingerprint(local, peer))
        peer["publicKey"] = "peer"; peer["signingKey"] = "replacement"
        XCTAssertNotEqual(original, try CallingWire.pairFingerprint(local, peer))
    }
}
