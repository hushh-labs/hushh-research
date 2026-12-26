import UIKit
import Capacitor
import FirebaseCore
import FirebaseAuth
import FirebaseMessaging
import GoogleSignIn
import Security
import UserNotifications
import AVFoundation
import WebKit
#if canImport(AppIntents)
import AppIntents
#endif

enum HushhFirebaseIdentity {
    static let sharedName = "hushh-shared-identity"
    static let uatAnalyticsAppID = "1:745506018753:ios:efea0fede200b1d1778b40"

    static var shared: FirebaseApp? { FirebaseApp.app(name: sharedName) }
    static var app: FirebaseApp? { shared ?? FirebaseApp.app() }
    static var auth: Auth { shared.map { Auth.auth(app: $0) } ?? Auth.auth() }

    static func configureSharedIdentity() {
        guard FirebaseApp.app()?.options.googleAppID == uatAnalyticsAppID else { return }
        guard let file = Bundle.main.path(forResource: "GoogleService-Info", ofType: "plist",
                                          inDirectory: "FirebaseIdentity"),
              let options = FirebaseOptions(contentsOfFile: file),
              options.projectID == "hushh-pda-uat", options.gcmSenderID == "745506018753",
              options.googleAppID == uatAnalyticsAppID,
              let clientID = options.clientID, !clientID.isEmpty else {
            preconditionFailure("UAT iOS shared Firebase identity is missing or invalid")
        }
        if shared == nil { FirebaseApp.configure(name: sharedName, options: options) }
        // Analytics stays on the default app. The notification bridge
        // explicitly requests and unregisters tokens for the shared sender.
        Messaging.messaging().isAutoInitEnabled = false
    }
}

/// Ensures an in-place TestFlight/Xcode install that switches identity/vault
/// environments (for example UAT `hushh-pda-uat` -> Dark Production `hushh-pda`)
/// starts with clean auth, vault keystore, preferences, and WebView storage,
/// while preserving same-environment upgrades (including Dark Prod <-> Prod).
enum HushhRuntimeEnvironmentGuard {
    static let defaultsBoundaryKey = "hushh.runtime_env_boundary.v1"
    private static let boundaryKeychainService = "com.hushh.pda.runtime_boundary"
    private static let boundaryKeychainAccount = "boundary_fingerprint"

    private static let productionHosts: Set<String> = [
        "api.hushh.ai",
        "api.hussh.ai",
        "api.hussh.si",
        "stage.api.hussh.ai",
        "stage.api.hussh.si",
        "consent-protocol-rpphvsc3tq-uc.a.run.app",
        "stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
        "one.hushh.ai",
        "one.hussh.ai",
        "one.hussh.si",
        "stage.one.hussh.ai",
        "stage.one.hussh.si",
    ]

    static func classifyBackendLane(backendUrl: String?) -> String {
        guard let raw = backendUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return "unknown"
        }
        let parsedHost = (URL(string: raw)?.host ?? raw)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if parsedHost.isEmpty {
            return "unknown"
        }
        if productionHosts.contains(parsedHost) {
            return "production"
        }
        if parsedHost.contains("uat") || parsedHost.contains("f2gsa4kfsq") {
            return "uat"
        }
        if parsedHost.contains("dev") || parsedHost == "localhost" || parsedHost == "127.0.0.1" {
            return "dev"
        }
        return parsedHost
    }

    static func fingerprint(projectId: String?, backendUrl: String?) -> String? {
        guard let project = projectId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !project.isEmpty else {
            return nil
        }
        let lane = classifyBackendLane(backendUrl: backendUrl)
        return "\(project)|\(lane)"
    }

    static func shouldResetForEnvironmentSwitch(
        storedFingerprint: String?,
        currentFingerprint: String,
        cachedJwtToken: String?,
        currentProjectId: String?,
        hasForeignUatFirebaseKeychain: Bool
    ) -> Bool {
        if let stored = storedFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines),
           !stored.isEmpty {
            return stored != currentFingerprint
        }
        if let token = cachedJwtToken, !token.isEmpty,
           !HushhAuthPlugin.jwtProjectMatches(token, expectedProjectId: currentProjectId) {
            return true
        }
        if currentProjectId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "hushh-pda",
           hasForeignUatFirebaseKeychain {
            return true
        }
        return false
    }

    static func bundledBackendUrl() -> String? {
        guard let file = Bundle.main.url(forResource: "capacitor.config", withExtension: "json"),
              let data = try? Data(contentsOf: file),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let plugins = json["plugins"] as? [String: Any] else {
            return nil
        }
        if let runtime = plugins["HushhRuntime"] as? [String: Any],
           let url = runtime["backendUrl"] as? String, !url.isEmpty {
            return url
        }
        if let vault = plugins["HushhVault"] as? [String: Any],
           let url = vault["backendUrl"] as? String, !url.isEmpty {
            return url
        }
        return nil
    }

    static func reconcileOnLaunch() {
        let projectId = HushhFirebaseIdentity.app?.options.projectID
        let backendUrl = bundledBackendUrl()
        guard let current = fingerprint(projectId: projectId, backendUrl: backendUrl) else {
            return
        }

        let stored = UserDefaults.standard.string(forKey: defaultsBoundaryKey)
            ?? readBoundaryFromKeychain()
        let cachedJwt = HushhAuthPlugin.persistedCachedIdToken()
        let hasForeignUatFirebase = hasFirebaseKeychainEntry(
            googleAppID: HushhFirebaseIdentity.uatAnalyticsAppID
        )

        if shouldResetForEnvironmentSwitch(
            storedFingerprint: stored,
            currentFingerprint: current,
            cachedJwtToken: cachedJwt,
            currentProjectId: projectId,
            hasForeignUatFirebaseKeychain: hasForeignUatFirebase
        ) {
            print("🧹 [HushhRuntimeEnvironmentGuard] Environment boundary shifted (\(stored ?? "unrecorded") -> \(current)); clearing cross-environment auth, vault keystore, and local state")
            performEnvironmentSwitchReset(currentProjectId: projectId)
        }

        persistBoundary(current)
    }

    private static func performEnvironmentSwitchReset(currentProjectId: String?) {
        do {
            try HushhFirebaseIdentity.auth.signOut()
        } catch {
            print("⚠️ [HushhRuntimeEnvironmentGuard] Failed signing out active Firebase auth: \(error)")
        }
        if let defaultApp = FirebaseApp.app(), defaultApp !== HushhFirebaseIdentity.app {
            do {
                try Auth.auth(app: defaultApp).signOut()
            } catch {
                print("⚠️ [HushhRuntimeEnvironmentGuard] Failed signing out default Firebase auth: \(error)")
            }
        }
        if currentProjectId?.lowercased() == "hushh-pda" {
            deleteKeychainService("firebase_auth_\(HushhFirebaseIdentity.uatAnalyticsAppID)")
        }
        GIDSignIn.sharedInstance.signOut()
        HushhAuthPlugin.clearPersistedSessionForEnvironmentSwitch()
        for service in [
            "com.hushh.pda.keystore",
            "hussh.chat.preview.v1",
            "hussh.sms.alarms.v1",
            "hussh.sms.deleted.v1",
        ] {
            deleteKeychainService(service)
        }
        HTTPCookieStorage.shared.removeCookies(since: .distantPast)
        if let bundleId = Bundle.main.bundleIdentifier {
            UserDefaults.standard.removePersistentDomain(forName: bundleId)
            UserDefaults.standard.synchronize()
        }
        // Clear WebKit storage asynchronously without blocking the main thread
        // (WKWebsiteDataStore completion runs on main); the JS boot guard also
        // enforces the same boundary synchronously before providers hydrate.
        let allTypes = WKWebsiteDataStore.allWebsiteDataTypes()
        WKWebsiteDataStore.default().removeData(ofTypes: allTypes, modifiedSince: .distantPast) {}
    }

    private static func hasFirebaseKeychainEntry(googleAppID: String) -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "firebase_auth_\(googleAppID)",
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        return SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess
    }

    private static func deleteKeychainService(_ service: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
        ]
        SecItemDelete(query as CFDictionary)
    }

    private static func readBoundaryFromKeychain() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: boundaryKeychainService,
            kSecAttrAccount as String: boundaryKeychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data {
            return String(data: data, encoding: .utf8)
        }
        return nil
    }

    private static func persistBoundary(_ fingerprint: String) {
        UserDefaults.standard.set(fingerprint, forKey: defaultsBoundaryKey)
        UserDefaults.standard.synchronize()
        guard let data = fingerprint.data(using: .utf8) else { return }
        let identity: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: boundaryKeychainService,
            kSecAttrAccount as String: boundaryKeychainAccount,
        ]
        SecItemDelete(identity as CFDictionary)
        var addQuery = identity
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        addQuery[kSecValueData as String] = data
        SecItemAdd(addQuery as CFDictionary, nil)
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {
    private static let consentNotificationCategory = "CONSENT_REQUEST"
    private static let consentReviewAction = "CONSENT_REVIEW"
    private static let consentApproveAction = "CONSENT_APPROVE"
    private static let consentDenyAction = "CONSENT_DENY"
    private static let emergencySmsNotificationCategory = "ONE_LOCATION_SMS_EMERGENCY"
    private static let emergencySmsOpenAction = "ONE_LOCATION_SMS_OPEN"
    private static let emergencySmsSound = "one_location_sms_alarm.wav"

    var window: UIWindow?
    private let nativeTestConfig = NativeTestConfiguration()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
#if canImport(AppIntents)
        if #available(iOS 16.0, *) {
            HusshOneAppShortcuts.updateAppShortcutParameters()
        }
#endif
        // Ensure Firebase is initialized once for native plugins and auth flows.
        // `FirebaseApp.app()` logs an error when no default app exists, even
        // when that is the normal first-launch state. Inspect the registry so
        // cold starts stay clean before configuring the default app.
        if FirebaseApp.allApps?.isEmpty != false {
            if Bundle.main.path(forResource: "GoogleService-Info", ofType: "plist") != nil {
                FirebaseApp.configure()
                print("✅ [AppDelegate] Firebase configured")
            } else {
                print("⚠️ [AppDelegate] GoogleService-Info.plist missing; Firebase not configured")
            }
        } else {
            print("ℹ️ [AppDelegate] Firebase already initialized")
        }

        HushhFirebaseIdentity.configureSharedIdentity()
        HushhRuntimeEnvironmentGuard.reconcileOnLaunch()
        AppLifecycleHandlers.install()
        if FirebaseApp.allApps?.isEmpty == false {
            Task { @MainActor in CallingCoordinator.shared.launch() }
        }
        NativeTestResetter.resetAppStateIfNeeded(configuration: nativeTestConfig)
        requestVoiceDeviceTestMicrophonePermissionIfNeeded()

        prepareEmergencySmsSound()
        registerNotificationCategories()
        Messaging.messaging().delegate = self
        logNotificationSettings(context: "didFinishLaunching")

        return true
    }
    
    // MARK: - Remote Notifications
    
    func application(_ application: UIApplication,
                     didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        guard FirebaseApp.app() != nil else {
            print("⚠️ [AppDelegate] APNs token received before Firebase initialization")
            return
        }
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
        // Pass APNs token to Firebase Messaging
        Messaging.messaging().apnsToken = deviceToken
        if let shared = HushhFirebaseIdentity.shared {
            Auth.auth(app: shared).setAPNSToken(deviceToken, type: .unknown)
        }
        print("✅ [AppDelegate] APNs token registered with Firebase Messaging")
        logNotificationSettings(context: "didRegisterForRemoteNotifications")
    }
    
    func application(_ application: UIApplication,
                     didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
        print("❌ [AppDelegate] Failed to register for remote notifications: \(error)")
        logNotificationSettings(context: "didFailToRegisterForRemoteNotifications")
    }

    func application(_ application: UIApplication,
                     didReceiveRemoteNotification userInfo: [AnyHashable : Any],
                     fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        if let shared = HushhFirebaseIdentity.shared, Auth.auth(app: shared).canHandleNotification(userInfo) {
            completionHandler(.noData)
            return
        }
        if ["location_share_revoked", "location_share_expired"].contains(userInfo["type"] as? String ?? ""),
           let user = userInfo["user_id"] as? String, let grant = userInfo["grant_id"] as? String,
           ChatPreviewKeys.recipientKey(userInfo) != nil {
            try? SmsAlarmLedger.markEnded(user: user, grant: grant)
        }
        if ["direct_message_read", "location_circle_chat_read"].contains(userInfo["type"] as? String ?? "") {
            let bridgeCompletion: (UIBackgroundFetchResult) -> Void = { _ in }
            NotificationCenter.default.post(name: Notification.Name("didReceiveRemoteNotification"), object: bridgeCompletion, userInfo: userInfo)
            _ = HushhNotificationsPlugin.handleReadSync(userInfo) { completionHandler(.newData) }
            return
        }
        NotificationCenter.default.post(
            name: Notification.Name("didReceiveRemoteNotification"),
            object: completionHandler,
            userInfo: userInfo
        )
        print(
            "📩 [AppDelegate] Remote notification received while appState=\(application.applicationState.debugLabel)"
        )
        completionHandler(.newData)
    }

    // Active/background transitions are observed by AppLifecycleHandlers
    // through the UIApplication notifications (installed in
    // didFinishLaunching), so they behave the same under the scene lifecycle,
    // where UIKit no longer calls the app delegate's transition methods.

    /// Called by AppLifecycleHandlers on activation.
    func logNotificationSettingsOnActivation() {
        logNotificationSettings(context: "didBecomeActive")
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        AppLifecycleHandlers.open(url: url, legacyOptions: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        AppLifecycleHandlers.continueActivity(userActivity)
    }

}

// MARK: - MessagingDelegate
extension AppDelegate: MessagingDelegate {
    func messaging(_ messaging: Messaging, didReceiveRegistrationToken fcmToken: String?) {
        if let fcmToken, !fcmToken.isEmpty {
            print("✅ [AppDelegate] Firebase Messaging registration token refreshed")
            logNotificationSettings(context: "didReceiveRegistrationToken")
        } else {
            print("⚠️ [AppDelegate] Firebase Messaging registration token missing")
        }
    }
}

private extension AppDelegate {
    /// Physical-device CI uses this DEBUG-only launch argument to surface the
    /// normal iOS microphone prompt before the benchmark. It has no release
    /// behavior, does not persist audio, and does not bypass user consent.
    func requestVoiceDeviceTestMicrophonePermissionIfNeeded() {
#if DEBUG
        guard ProcessInfo.processInfo.arguments.contains("-HUSSHVoiceDevicePermissionBootstrap") else {
            return
        }
        let session = AVAudioSession.sharedInstance()
        guard session.recordPermission == .undetermined else { return }
        session.requestRecordPermission { _ in }
#endif
    }

    func registerNotificationCategories() {
        let reviewAction = UNNotificationAction(
            identifier: Self.consentReviewAction,
            title: "Review",
            options: [.foreground]
        )
        let approveAction = UNNotificationAction(
            identifier: Self.consentApproveAction,
            title: "Approve",
            options: [.foreground]
        )
        let denyAction = UNNotificationAction(
            identifier: Self.consentDenyAction,
            title: "Deny",
            options: [.foreground, .destructive]
        )
        let consentCategory = UNNotificationCategory(
            identifier: Self.consentNotificationCategory,
            actions: [reviewAction, approveAction, denyAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        let emergencyOpenAction = UNNotificationAction(
            identifier: Self.emergencySmsOpenAction,
            title: "Open live location",
            options: [.foreground]
        )
        let emergencyCategory = UNNotificationCategory(
            identifier: Self.emergencySmsNotificationCategory,
            actions: [emergencyOpenAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        UNUserNotificationCenter.current().setNotificationCategories([
            consentCategory,
            emergencyCategory,
        ])
        print(
            "✅ [AppDelegate] Registered notification categories: \(Self.consentNotificationCategory), \(Self.emergencySmsNotificationCategory)"
        )
    }

    func prepareEmergencySmsSound() {
        // Use a full 10.2 s (30 * 0.34 s seamless loop) siren for APNs lock-screen
        // delivery and foreground looping, well within iOS's 30 s custom sound cap.
        writeEmergencySiren(named: Self.emergencySmsSound, duration: 10.2)
        writeEmergencySiren(named: EmergencySmsCueHandoff.sound, duration: EmergencySmsCueHandoff.soundSeconds)
    }

    func writeEmergencySiren(named name: String, duration: Double) {
        do {
            let fileManager = FileManager.default
            guard let libraryDirectory = fileManager.urls(
                for: .libraryDirectory,
                in: .userDomainMask
            ).first else {
                return
            }
            let soundsDirectory = libraryDirectory.appendingPathComponent(
                "Sounds",
                isDirectory: true
            )
            try fileManager.createDirectory(
                at: soundsDirectory,
                withIntermediateDirectories: true
            )
            let soundURL = soundsDirectory.appendingPathComponent(name)
            let sampleRate = 44_100.0
            let minExpectedBytes = Int(sampleRate * duration * 2.0 * 0.9)
            if fileManager.fileExists(atPath: soundURL.path),
               let attrs = try? fileManager.attributesOfItem(atPath: soundURL.path),
               let fileSize = attrs[.size] as? Int,
               fileSize >= minExpectedBytes {
                return
            }
            if fileManager.fileExists(atPath: soundURL.path) {
                try? fileManager.removeItem(at: soundURL)
            }

            guard
                let format = AVAudioFormat(
                    commonFormat: .pcmFormatInt16,
                    sampleRate: sampleRate,
                    channels: 1,
                    interleaved: false
                ),
                let buffer = AVAudioPCMBuffer(
                    pcmFormat: format,
                    frameCapacity: AVAudioFrameCount(sampleRate * duration)
                ),
                let samples = buffer.int16ChannelData?[0]
            else {
                return
            }

            buffer.frameLength = buffer.frameCapacity
            var phase = 0.0
            for frame in 0..<Int(buffer.frameLength) {
                let time = Double(frame) / sampleRate
                let pulseOffset = time.truncatingRemainder(dividingBy: 0.34)
                let isPulse = pulseOffset < 0.24
                let frequency = 980.0 - (360.0 * min(pulseOffset / 0.24, 1.0))
                phase += (2.0 * Double.pi * frequency) / sampleRate
                let envelope = isPulse
                    ? sin(Double.pi * pulseOffset / 0.24) * 0.55
                    : 0.0
                samples[frame] = Int16(
                    max(-1.0, min(1.0, sin(phase) * envelope)) * Double(Int16.max)
                )
            }

            let audioFile = try AVAudioFile(
                forWriting: soundURL,
                settings: format.settings,
                commonFormat: .pcmFormatInt16,
                interleaved: false
            )
            try audioFile.write(from: buffer)
            print("✅ [AppDelegate] Emergency SMS notification sound ready: \(name)")
        } catch {
            print("⚠️ [AppDelegate] Emergency SMS sound setup failed: \(error.localizedDescription)")
        }
    }

    func logNotificationSettings(context: String) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            print(
                "🔔 [AppDelegate] Notification settings (\(context)): auth=\(settings.authorizationStatus.debugLabel) alert=\(settings.alertSetting.debugLabel) badge=\(settings.badgeSetting.debugLabel) sound=\(settings.soundSetting.debugLabel) center=\(settings.notificationCenterSetting.debugLabel) lock=\(settings.lockScreenSetting.debugLabel) banner=\(settings.alertSetting.debugLabel)"
            )
        }
    }
}

private extension UIApplication.State {
    var debugLabel: String {
        switch self {
        case .active:
            return "active"
        case .inactive:
            return "inactive"
        case .background:
            return "background"
        @unknown default:
            return "unknown"
        }
    }
}

private extension UNAuthorizationStatus {
    var debugLabel: String {
        switch self {
        case .authorized:
            return "authorized"
        case .denied:
            return "denied"
        case .ephemeral:
            return "ephemeral"
        case .notDetermined:
            return "not_determined"
        case .provisional:
            return "provisional"
        @unknown default:
            return "unknown"
        }
    }
}

private extension UNNotificationSetting {
    var debugLabel: String {
        switch self {
        case .enabled:
            return "enabled"
        case .disabled:
            return "disabled"
        case .notSupported:
            return "not_supported"
        @unknown default:
            return "unknown"
        }
    }
}
