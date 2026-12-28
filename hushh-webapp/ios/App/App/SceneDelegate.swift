import UIKit
import Capacitor
import WebKit
import GoogleSignIn
import FirebaseAuth

/// UIScene lifecycle for the single-window shell.
///
/// Builds linked against the iOS 27 SDK trap at scene creation when an app
/// has not adopted the scene lifecycle (UIKit's
/// `EvaluateRuntimeIssueForNoSceneLifecycleAdoption`), so this delegate is
/// load-bearing from Xcode 27 on. The window still comes from `Main.storyboard`
/// (named by `UISceneStoryboardFile` in Info.plist); this class only carries
/// the callbacks UIKit routes to the scene instead of the app delegate: the
/// active/background transitions and URL opens. Capacitor's App plugin keeps
/// working unchanged because UIKit still posts the `UIApplication.*Notification`
/// family for a single-scene app.
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        // A cold start from a URL or a Universal Link arrives here, not in the
        // app delegate's open/continue handlers.
        for context in connectionOptions.urlContexts {
            _ = AppLifecycleHandlers.open(url: context.url, options: context.options)
        }
        for activity in connectionOptions.userActivities {
            _ = AppLifecycleHandlers.continueActivity(activity)
        }
    }

    // UIApplication notifications are the primary lifecycle source because
    // sceneDidBecomeActive can run before UIKit reports `.active`. Keep the
    // scene callbacks as a bounded fallback: XCTest and some scene restores
    // can deliver the inactive transition but delay the active notification.
    // The fallback waits for the actual active state before publishing, so it
    // cannot make a shield releasable while the app is still inactive.
    func sceneWillResignActive(_ scene: UIScene) {
        AppLifecycleHandlers.willResignActive()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        AppLifecycleHandlers.didEnterBackground()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        AppLifecycleHandlers.didBecomeActiveFromScene()
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            _ = AppLifecycleHandlers.open(url: context.url, options: context.options)
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        _ = AppLifecycleHandlers.continueActivity(userActivity)
    }
}

/// The lifecycle work the shell does. Active/inactive/background transitions
/// come from the UIApplication notifications, which UIKit posts for a
/// single-scene app under either lifecycle and only after
/// `UIApplication.shared.applicationState` has changed (the scene delegate's
/// callbacks run before it does). URL and Universal Link opens come from
/// whichever delegate UIKit routes them to.
@MainActor
enum AppLifecycleHandlers {
    private static var observers: [NSObjectProtocol] = []

    /// Called once from didFinishLaunching.
    static func install() {
        guard observers.isEmpty else { return }
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { willResignActive() }
            },
            center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { didEnterBackground() }
            },
            center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { didBecomeActive() }
            },
        ]
    }

    static func willResignActive() {
        NativeWebMediaLifecycle.shared.suspend()
        // Cover the WebView before iOS captures an app-switcher snapshot. The
        // cover remains after resume until JavaScript acknowledges this exact
        // lifecycle generation after the resumed document is ready to be shown.
        HushhSessionPrivacyShield.shared.protectForAppInactive()
    }

    static func didEnterBackground() {
        finishStartedWork()
        NativeWebMediaLifecycle.shared.suspend()
        HushhSessionPrivacyShield.shared.markAppBackgrounded()
    }

    private static var workTask = UIBackgroundTaskIdentifier.invalid

    /// Waits while Mail has an email on its way: see `onItsWay` in mail-held-sends.ts.
    private static let untilMailIsSent = """
    const end = Date.now() + 25000;
    while (globalThis.mailOnItsWay > 0 && Date.now() < end) await new Promise((next) => setTimeout(next, 200));
    """

    /// iOS puts the page to sleep as soon as the owner leaves, which stops an
    /// email halfway. Background time covers the app but not the page, and a
    /// script that has not returned keeps the page awake. It returns at once
    /// when no email is on its way.
    private static func finishStartedWork() {
        // The scene and the application both report the same transition.
        guard workTask == .invalid,
              let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
              let host = scene.windows.lazy.compactMap({ $0.rootViewController as? CAPBridgeViewController }).first,
              let webView = host.webView else { return }
        let task = UIApplication.shared.beginBackgroundTask {
            MainActor.assumeIsolated { endStartedWork() }
        }
        workTask = task
        webView.callAsyncJavaScript(untilMailIsSent, arguments: [:], in: nil, in: .page) { _ in
            MainActor.assumeIsolated { if workTask == task { endStartedWork() } }
        }
    }

    private static func endStartedWork() {
        guard workTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(workTask)
        workTask = .invalid
    }

    static func didBecomeActive() {
        endStartedWork()
        NativeWebMediaLifecycle.shared.resumePlayback()
        HushhSessionPrivacyShield.shared.markAppActive()
        (UIApplication.shared.delegate as? AppDelegate)?.logNotificationSettingsOnActivation()
        OneVoiceInvocationCoordinator.shared.publishAvailability(state: "foregrounded")
        OneSystemActionInvocationCoordinator.shared.publishAvailability(state: "foregrounded")
        OneSystemRequestInvocationCoordinator.shared.publishAvailability(state: "foregrounded")
    }

    /// Scene callbacks precede UIKit's active state on some OS versions. A
    /// busy WebKit/simulator resume can take longer than the old 200 ms fallback.
    /// Wait for actual UIKit activation, bounded to five seconds; this never
    /// acknowledges the cover on behalf of the resumed JavaScript document.
    static func didBecomeActiveFromScene(attempt: Int = 0) {
        guard UIApplication.shared.applicationState == .active else {
            guard attempt < 100 else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                didBecomeActiveFromScene(attempt: attempt + 1)
            }
            return
        }
        // The notification path owns availability publication. This fallback
        // only repairs the shield's active state when that notification was
        // delayed or absent for the resumed scene.
        NativeWebMediaLifecycle.shared.resumePlayback()
        HushhSessionPrivacyShield.shared.markAppActive()
    }

    static func open(url: URL, options: UIScene.OpenURLOptions) -> Bool {
        var legacyOptions: [UIApplication.OpenURLOptionsKey: Any] = [
            .openInPlace: options.openInPlace,
        ]
        if let sourceApplication = options.sourceApplication {
            legacyOptions[.sourceApplication] = sourceApplication
        }
        if let annotation = options.annotation {
            legacyOptions[.annotation] = annotation
        }
        return open(url: url, legacyOptions: legacyOptions)
    }

    static func open(url: URL, legacyOptions: [UIApplication.OpenURLOptionsKey: Any]) -> Bool {
        // Google Sign-In URL callback first; then Capacitor's proxy, which
        // posts capacitorOpenURL so the App plugin can report the open.
        if GIDSignIn.sharedInstance.handle(url) {
            return true
        }
        if let shared = HushhFirebaseIdentity.shared, Auth.auth(app: shared).canHandle(url) {
            return true
        }
        return ApplicationDelegateProxy.shared.application(UIApplication.shared, open: url, options: legacyOptions)
    }

    static func continueActivity(_ userActivity: NSUserActivity) -> Bool {
        // Universal Links; the proxy posts capacitorOpenUniversalLink.
        ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: userActivity, restorationHandler: { _ in })
    }
}
