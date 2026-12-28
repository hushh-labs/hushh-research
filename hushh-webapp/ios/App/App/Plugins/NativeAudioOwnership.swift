import Foundation
import UIKit
import WebKit

/// Calls, one-shot command capture, and live voice share the process audio
/// session. None of them may hijack or deactivate another active owner's
/// session during capture or teardown.
enum NativeAudioOwnership {
    enum Kind: Equatable { case foregroundVoice, liveVoice, callKit }
    private static let lock = NSLock()
    private static var owner: ObjectIdentifier?
    private static var kind: Kind?
    private static var callKitActivated = false

    static var currentKind: Kind? {
        lock.lock(); defer { lock.unlock() }
        return kind
    }

    static func claim(_ instance: AnyObject, kind requested: Kind = .foregroundVoice) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if owner == ObjectIdentifier(instance) { return kind == requested }
        guard owner == nil else { return false }
        owner = ObjectIdentifier(instance)
        kind = requested
        callKitActivated = false
        return true
    }

    @discardableResult
    static func setCallKitActivated(_ active: Bool, for instance: AnyObject) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard owner == ObjectIdentifier(instance), kind == .callKit else { return false }
        callKitActivated = active
        return true
    }

    static func allowsCallKitAudio(for instance: AnyObject) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return owner == ObjectIdentifier(instance) && kind == .callKit && callKitActivated
    }

    static func release(_ instance: AnyObject) {
        lock.lock(); defer { lock.unlock() }
        if owner == ObjectIdentifier(instance) {
            owner = nil
            kind = nil
            callKitActivated = false
        }
    }
}

/// Native lifecycle enforcement does not depend on the suspended JS event loop.
/// This stops current WebView capture; it does not admit background calling.
@MainActor
protocol NativeWebMediaTarget: AnyObject {
    func stopForegroundCapture()
    func setForegroundPlaybackSuspended(_ suspended: Bool, completion: @escaping @MainActor () -> Void)
}

extension WKWebView: NativeWebMediaTarget {
    func stopForegroundCapture() {
        setMicrophoneCaptureState(.none, completionHandler: nil)
        setCameraCaptureState(.none, completionHandler: nil)
    }

    func setForegroundPlaybackSuspended(_ suspended: Bool, completion: @escaping @MainActor () -> Void) {
        setAllMediaPlaybackSuspended(suspended, completionHandler: completion)
    }
}

@MainActor
final class NativeWebMediaLifecycle {
    static let shared = NativeWebMediaLifecycle()
    private weak var target: (any NativeWebMediaTarget)?
    private let isAppActive: @MainActor () -> Bool
    private var generation = 0
    private var suspended = true

    init(isAppActive: @escaping @MainActor () -> Bool = { UIApplication.shared.applicationState == .active }) {
        self.isAppActive = isAppActive
    }

    func attach(_ target: any NativeWebMediaTarget) {
        if let previous = self.target, previous !== target {
            previous.stopForegroundCapture()
            previous.setForegroundPlaybackSuspended(true, completion: {})
        }
        self.target = target
        if isAppActive() { resumePlayback() } else { suspend() }
    }

    func suspend() {
        generation += 1
        suspended = true
        target?.stopForegroundCapture()
        applyPlaybackState()
    }

    func resumePlayback() {
        guard isAppActive() else { suspend(); return }
        generation += 1
        suspended = false
        // Capture stays stopped. Only a fresh foreground action may request it.
        applyPlaybackState()
    }

    private func applyPlaybackState() {
        guard let target else { return }
        let epoch = generation
        target.setForegroundPlaybackSuspended(suspended) { [weak self, weak target] in
            guard let target else { return }
            guard let self, self.target === target else {
                // A retired host's late resume must not restart its playback.
                target.stopForegroundCapture()
                target.setForegroundPlaybackSuspended(true, completion: {})
                return
            }
            if !self.suspended && !self.isAppActive() { self.suspend(); return }
            // An old WebKit completion must not overwrite a newer lifecycle.
            if self.generation != epoch { self.applyPlaybackState() }
        }
    }
}
