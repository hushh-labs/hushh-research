import Network
import UIKit
import Capacitor
import WebKit

enum NativeWebSafeArea {
    static func topInset(for webView: WKWebView, in window: UIWindow) -> CGFloat {
        let webTop = webView.convert(webView.bounds, to: window).minY
        return max(0, window.safeAreaInsets.top - webTop)
    }
}

enum HushhNativeDocumentAuthorityState: Equatable {
    case pending
    case committed(String)

    func authorizes(_ requested: String) -> Bool {
        guard case let .committed(document) = self else { return false }
        return document == requested
    }
}

/// Observes committed main-frame navigations without replacing Capacitor's
/// navigation handler. Unimplemented optional methods forward to the original
/// handler through Objective-C message forwarding.
final class HushhMainFrameNavigationDelegate: NSObject, WKNavigationDelegate {
    private weak var target: WKNavigationDelegate?
    private let didCommitMainFrame: (WKWebView) -> Void

    init(target: WKNavigationDelegate?, didCommitMainFrame: @escaping (WKWebView) -> Void) {
        self.target = target
        self.didCommitMainFrame = didCommitMainFrame
    }

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || target?.responds(to: selector) == true
    }

    override func forwardingTarget(for selector: Selector!) -> Any? {
        if target?.responds(to: selector) == true { return target }
        return super.forwardingTarget(for: selector)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        target?.webView?(webView, didCommit: navigation)
        didCommitMainFrame(webView)
    }
}

/// Keeps the Capacitor WKWebView behaving like a native app shell rather than
/// Safari: disables link/image Peek & Pop previews, browser history edge-swipes,
/// and automatic phone/address/date data-detector linkification.
enum HushhNativeWebViewInteractionPolicy {
    static func apply(to configuration: WKWebViewConfiguration) {
        configuration.dataDetectorTypes = []
    }

    static func apply(to webView: WKWebView) {
        webView.allowsLinkPreview = false
        webView.allowsBackForwardNavigationGestures = false
    }
}

/// Suppresses WKWebView's built-in browser element context menus (link previews,
/// "Open Link", "Add to Reading List", "Save to Photos") while forwarding every
/// other WKUIDelegate call (JS alert/confirm/prompt, CapacitorCookies sync bridge,
/// and window.open) to Capacitor's original handler.
final class HushhNativeUIDelegateForwarder: NSObject, WKUIDelegate {
    private weak var target: WKUIDelegate?

    init(target: WKUIDelegate?) {
        self.target = target
    }

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || target?.responds(to: selector) == true
    }

    override func forwardingTarget(for selector: Selector!) -> Any? {
        if target?.responds(to: selector) == true { return target }
        return super.forwardingTarget(for: selector)
    }

    func webView(
        _ webView: WKWebView,
        contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
        completionHandler: @escaping (UIContextMenuConfiguration?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct HushhNativeRouter: Router {
    private static let nativeStaticPersonProfileRef = "00000000-0000-4000-8000-000000000001"
    private static let personProfileRoutePrefix = "/people/"
    private static let personProfileStaticAssetNames: Set<String> = [
        "__next._full.txt",
        "__next._head.txt",
        "__next._index.txt",
        "__next._tree.txt",
        "__next.people.$d$personRef.__PAGE__.txt",
        "__next.people.$d$personRef.txt",
        "__next.people.txt",
        "index.html",
        "index.txt",
    ]

    var basePath: String = ""

    func route(for path: String) -> String {
        if let personProfileAssetPath = personProfileAssetPath(for: path) {
            return basePath + personProfileAssetPath
        }

        let pathUrl = URL(fileURLWithPath: path)

        if pathUrl.pathExtension.isEmpty {
            return basePath + "/index.html"
        }

        // Next.js static export with trailingSlash writes Flight payloads at
        // `<route>/index.txt`, while client router.push('/one/<app>') without a
        // trailing slash requests `<route>.txt`. Fall back to `<route>/index.txt`
        // when the direct `.txt` file is absent so packaged navigation stays SPA.
        if path.hasSuffix(".txt"), !path.hasSuffix("/index.txt") {
            let directPath = basePath + path
            if !FileManager.default.fileExists(atPath: directPath) {
                let stem = String(path.dropLast(4))
                if !stem.isEmpty {
                    let trailingIndexPath = basePath + stem + "/index.txt"
                    if FileManager.default.fileExists(atPath: trailingIndexPath) {
                        return trailingIndexPath
                    }
                }
            }
        }

        return basePath + path
    }

    func personProfileAssetPath(for path: String) -> String? {
        guard path.hasPrefix(Self.personProfileRoutePrefix) else {
            return nil
        }

        let remainder = path.dropFirst(Self.personProfileRoutePrefix.count)
        guard !remainder.isEmpty else {
            return nil
        }
        if remainder.hasSuffix(".txt") && !remainder.contains("/") {
            let personRef = remainder.dropLast(4)
            guard !personRef.isEmpty else {
                return nil
            }
            return "\(Self.personProfileRoutePrefix)\(Self.nativeStaticPersonProfileRef)/index.txt"
        }

        let parts = remainder.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        guard let personRef = parts.first, !personRef.isEmpty else {
            return nil
        }

        let assetName: String
        if parts.count == 1 || parts[1].isEmpty {
            assetName = "index.html"
        } else {
            assetName = String(parts[1])
        }

        guard Self.personProfileStaticAssetNames.contains(assetName) else {
            return nil
        }

        return "\(Self.personProfileRoutePrefix)\(Self.nativeStaticPersonProfileRef)/\(assetName)"
    }
}

enum HushhPackagedRouteData {
    static let mimeType = "text/x-component"
    static let responseHeaders: [String: String] = [
        "Content-Type": mimeType,
        "Cache-Control": "no-store",
        "Vary": "RSC, Next-Router-State-Tree",
    ]

    private static let canonicalRoutePattern = try! NSRegularExpression(
        pattern: "^/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+/?$"
    )
    private static let nativeStaticPersonProfileRef = "00000000-0000-4000-8000-000000000001"
    private static let personProfileRoutePrefix = "/people/"

    static func assetPath(
        encodedPath: String?,
        method: String?,
        isMainFrame: Bool,
        headers: [String: String]
    ) -> String? {
        guard method?.uppercased() == "GET", !isMainFrame, let encodedPath else { return nil }
        guard headers.contains(where: { $0.key.caseInsensitiveCompare("RSC") == .orderedSame && $0.value == "1" }) else {
            return nil
        }
        guard headers.keys.contains(where: { $0.caseInsensitiveCompare("Next-Router-State-Tree") == .orderedSame }) else {
            return nil
        }
        if headers.keys.contains(where: {
            $0.caseInsensitiveCompare("Next-Router-Segment-Prefetch") == .orderedSame ||
                $0.caseInsensitiveCompare("Next-Router-Prefetch") == .orderedSame
        }) {
            return nil
        }

        if encodedPath == "/" { return "/index.txt" }
        let range = NSRange(encodedPath.startIndex..<encodedPath.endIndex, in: encodedPath)
        guard canonicalRoutePattern.firstMatch(in: encodedPath, options: [], range: range) != nil else {
            return nil
        }

        // Next's full route fetch/prefetch requests the extensionless route URL, while
        // Capacitor serves /index.html for extensionless URLs. Map canonical RSC route
        // requests to the static export's <route>/index.txt Flight payload.
        let trimmed = encodedPath.hasSuffix("/") ? String(encodedPath.dropLast()) : encodedPath
        return "\(trimmed)/index.txt"
    }

    static func loadPayload(
        basePath: String,
        encodedPath: String?,
        method: String?,
        isMainFrame: Bool,
        headers: [String: String]
    ) -> Data? {
        guard !basePath.isEmpty,
              let relativePath = assetPath(
                  encodedPath: encodedPath,
                  method: method,
                  isMainFrame: isMainFrame,
                  headers: headers
              ) else {
            return nil
        }

        if let encodedPath, encodedPath.hasPrefix(personProfileRoutePrefix) {
            let remainder = encodedPath.dropFirst(personProfileRoutePrefix.count)
            let trimmedRef = remainder.hasSuffix("/") ? String(remainder.dropLast()) : String(remainder)
            if !trimmedRef.isEmpty, !trimmedRef.contains("/") {
                let templatePath = "\(basePath)\(personProfileRoutePrefix)\(nativeStaticPersonProfileRef)/index.txt"
                guard let source = try? Data(contentsOf: URL(fileURLWithPath: templatePath)),
                      let text = String(data: source, encoding: .utf8) else {
                    return nil
                }
                return Data(text.replacingOccurrences(of: nativeStaticPersonProfileRef, with: trimmedRef).utf8)
            }
        }

        let fullPath = basePath + relativePath
        guard FileManager.default.fileExists(atPath: fullPath) else { return nil }
        return try? Data(contentsOf: URL(fileURLWithPath: fullPath))
    }
}

final class HushhPackagedRouteDataSchemeHandler: NSObject, WKURLSchemeHandler {
    private let fallback: WKURLSchemeHandler
    private let basePathProvider: () -> String
    private let serverUrlProvider: () -> URL?

    init(
        fallback: WKURLSchemeHandler,
        basePathProvider: @escaping () -> String,
        serverUrlProvider: @escaping () -> URL?
    ) {
        self.fallback = fallback
        self.basePathProvider = basePathProvider
        self.serverUrlProvider = serverUrlProvider
        super.init()
    }

    private func isUsingLiveReload(_ localUrl: URL) -> Bool {
        guard let serverUrl = serverUrlProvider(), let serverScheme = serverUrl.scheme else { return false }
        return serverScheme.caseInsensitiveCompare(localUrl.scheme ?? "") != .orderedSame
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        if let url = urlSchemeTask.request.url, !isUsingLiveReload(url) {
            let headers = urlSchemeTask.request.allHTTPHeaderFields ?? [:]
            let fetchDest = headers.first { $0.key.caseInsensitiveCompare("Sec-Fetch-Dest") == .orderedSame }?.value.lowercased()
            let fetchMode = headers.first { $0.key.caseInsensitiveCompare("Sec-Fetch-Mode") == .orderedSame }?.value.lowercased()
            let isMainFrame = fetchDest == "document" || fetchMode == "navigate"
            let encodedPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath
            if let data = HushhPackagedRouteData.loadPayload(
                basePath: basePathProvider(),
                encodedPath: encodedPath,
                method: urlSchemeTask.request.httpMethod,
                isMainFrame: isMainFrame,
                headers: headers
            ),
            let response = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: nil,
                headerFields: HushhPackagedRouteData.responseHeaders
            ) {
                urlSchemeTask.didReceive(response)
                urlSchemeTask.didReceive(data)
                urlSchemeTask.didFinish()
                return
            }
        }
        fallback.webView(webView, start: urlSchemeTask)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        fallback.webView(webView, stop: urlSchemeTask)
    }
}

/**
 * MyViewController - Custom Capacitor Bridge View Controller
 * 
 * This is the iOS equivalent of Android's MainActivity.kt
 * Registers native Hushh plugins with the Capacitor bridge.
 *
 * Following Capacitor 8 documentation:
 * https://capacitorjs.com/docs/ios/custom-code#register-the-plugin
 */
class MyViewController: CAPBridgeViewController, WKScriptMessageHandler {
    private let nativeTestConfig = NativeTestConfiguration()
    private var rendererScript: WKUserScript?
    private var nativeTestStatusLabel: NativeTestStatusLabel?
    private var nativeTestPollTimer: Timer?
    private var nativeTestPollInFlight = false
    #if DEBUG || HUSHH_NATIVE_SHELL_QUALIFICATION
    private var vaultLayoutProbe: NativeVaultLayoutProbe?
    #endif
    #if DEBUG || HUSHH_NATIVE_HISTORY_STUDY
    private var historyQualification: UIViewController?
    private var historyQualificationAttempted = false
    private var historyQualificationObserver: NSObjectProtocol?
    private var historyQualificationLauncher: UIButton?
    #endif
    private var launchCover: UIView?
    private var launchCoverObservation: NSKeyValueObservation?
    private let networkMonitor = NWPathMonitor()
    private var networkOnline: Bool?
    private var pendingOfflineReport: DispatchWorkItem?
    private var networkForegroundObservers: [NSObjectProtocol] = []
    private static let offlineReportDelay: TimeInterval = 1.5
    private var safeAreaObservation: NSKeyValueObservation?
    private var lastPublishedSafeAreaTop: CGFloat?
    private var lastPublishedSafeAreaBottom: CGFloat?
    private static let launchCoverSafetyTimeout: TimeInterval = 4
    private static let launchCoverFadeDuration: TimeInterval = 0.12
    private var navigationDelegateForwarder: HushhMainFrameNavigationDelegate?
    private var uiDelegateForwarder: HushhNativeUIDelegateForwarder?
    private var committedDocumentReadGeneration: UInt64 = 0
    private(set) var committedNativeDocumentId: String?
    private(set) var documentAuthorityState: HushhNativeDocumentAuthorityState = .pending
    private var localScheme: String?
    private var initialAssetBasePath: String = ""
    private var configuredServerURL: URL?

    override open func router() -> Router {
        HushhNativeRouter()
    }

    override open func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        localScheme = instanceConfiguration.localURL.scheme ?? "capacitor"
        initialAssetBasePath = instanceConfiguration.appLocation.path
        configuredServerURL = instanceConfiguration.serverURL
        let config = super.webViewConfiguration(for: instanceConfiguration)
        // Allow live Voice WebAudio playback to unlock cleanly in WKWebView
        // without deadlocking iOS half-duplex capture when greeting audio starts.
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        HushhNativeWebViewInteractionPolicy.apply(to: config)
        return config
    }

    private func currentAssetBasePath() -> String {
        let bridged = getServerBasePath()
        return bridged.isEmpty ? initialAssetBasePath : bridged
    }

    static func wrapSchemeHandler(
        in configuration: WKWebViewConfiguration,
        scheme: String,
        wrapper: (WKURLSchemeHandler) -> WKURLSchemeHandler
    ) -> WKWebViewConfiguration {
        let resolvedScheme: String
        let existing: WKURLSchemeHandler
        if let direct = configuration.urlSchemeHandler(forURLScheme: scheme) {
            resolvedScheme = scheme
            existing = direct
        } else if let lower = configuration.urlSchemeHandler(forURLScheme: scheme.lowercased()) {
            resolvedScheme = scheme.lowercased()
            existing = lower
        } else {
            return configuration
        }
        let next = WKWebViewConfiguration()
        next.processPool = configuration.processPool
        next.preferences = configuration.preferences
        next.userContentController = configuration.userContentController
        next.websiteDataStore = configuration.websiteDataStore
        next.suppressesIncrementalRendering = configuration.suppressesIncrementalRendering
        next.applicationNameForUserAgent = configuration.applicationNameForUserAgent
        next.allowsAirPlayForMediaPlayback = configuration.allowsAirPlayForMediaPlayback
        next.mediaTypesRequiringUserActionForPlayback = configuration.mediaTypesRequiringUserActionForPlayback
        next.defaultWebpagePreferences = configuration.defaultWebpagePreferences
        next.limitsNavigationsToAppBoundDomains = configuration.limitsNavigationsToAppBoundDomains
        next.allowsInlineMediaPlayback = configuration.allowsInlineMediaPlayback
        next.selectionGranularity = configuration.selectionGranularity
        next.allowsPictureInPictureMediaPlayback = configuration.allowsPictureInPictureMediaPlayback
        next.dataDetectorTypes = configuration.dataDetectorTypes
        next.ignoresViewportScaleLimits = configuration.ignoresViewportScaleLimits
        next.setURLSchemeHandler(wrapper(existing), forURLScheme: resolvedScheme)
        return next
    }

    override open func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        // Capacitor replaces userContentController after its configuration
        // hook. Install against the final controller before WK creates the
        // document. This selects rendering, never operation/information authority.
        #if DEBUG && targetEnvironment(simulator)
        if Bundle.main.bundleIdentifier == "com.hushh.app",
           Bundle.main.object(forInfoDictionaryKey: "HushhSharedDevSimulator") as? String == "true" {
            configuration.userContentController.addUserScript(WKUserScript(source: """
                if (location.protocol === 'app:' && location.hostname === 'localhost') {
                  Object.defineProperty(window, '__HUSHH_SHARED_DEV_SIMULATOR__', { value: true });
                }
                """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        #endif
        let script = rendererBootstrap()
        rendererScript = script
        configuration.userContentController.addUserScript(script)
        let effectiveConfiguration: WKWebViewConfiguration
        if let scheme = localScheme {
            effectiveConfiguration = Self.wrapSchemeHandler(in: configuration, scheme: scheme) { [weak self] fallback in
                HushhPackagedRouteDataSchemeHandler(
                    fallback: fallback,
                    basePathProvider: { [weak self] in self?.currentAssetBasePath() ?? "" },
                    serverUrlProvider: { [weak self] in self?.configuredServerURL }
                )
            }
        } else {
            effectiveConfiguration = configuration
        }
        let createdWebView = super.webView(with: frame, configuration: effectiveConfiguration)
        HushhNativeWebViewInteractionPolicy.apply(to: createdWebView)
        return createdWebView
    }

    private func rendererBootstrap() -> WKUserScript {
        let eligible: Bool
        if #available(iOS 26.0, *) {
            eligible = NativeDrawerQualificationPolicy.deviceEligible
        } else { eligible = false }
        return WKUserScript(
            source: """
                const __hushhCrypto = globalThis.crypto;
                let __hushhNativeDocumentId = __hushhCrypto?.randomUUID?.();
                if (!__hushhNativeDocumentId && __hushhCrypto?.getRandomValues) {
                  const __hushhBytes = __hushhCrypto.getRandomValues(new Uint8Array(16));
                  __hushhBytes[6] = (__hushhBytes[6] & 0x0f) | 0x40;
                  __hushhBytes[8] = (__hushhBytes[8] & 0x3f) | 0x80;
                  const __hushhHex = Array.from(__hushhBytes, value => value.toString(16).padStart(2, '0')).join('');
                  __hushhNativeDocumentId = `${__hushhHex.slice(0, 8)}-${__hushhHex.slice(8, 12)}-${__hushhHex.slice(12, 16)}-${__hushhHex.slice(16, 20)}-${__hushhHex.slice(20)}`;
                }
                if (__hushhNativeDocumentId) {
                  Object.defineProperty(window, '__HUSHH_NATIVE_DOCUMENT_ID__', {value: __hushhNativeDocumentId});
                }
                Object.defineProperty(window, '__HUSHH_NATIVE_DRAWER_BOOTSTRAP__', {value: Object.freeze({
                  contractVersion: 1,
                  documentId: __hushhNativeDocumentId,
                  liveInterfaceSwitch: \(NativeDrawerQualificationPolicy.experimentalInterfaceAvailable ? "true" : "false"),
                  nativeInterfacePreference: \(NativeDrawerQualificationPolicy.experimentalInterfaceAvailable ? "true" : "false"),
                  enabled: \(eligible ? "true" : "false"),
                  coherentShell: \(eligible && NativeDrawerQualificationPolicy.coherentShell ? "true" : "false"),
                  ownedChoices: \(eligible && NativeDrawerQualificationPolicy.coherentShell && UIDevice.current.userInterfaceIdiom == .phone ? "true" : "false"),
                  walletCardForms: \(eligible && NativeDrawerQualificationPolicy.coherentShell && UIDevice.current.userInterfaceIdiom == .phone ? "true" : "false")
                })});
                """,
            injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    // Apply this device choice to future documents as well as the current
    // presentation. Preserve every other bridge script and its injection order.
    func refreshRendererBootstrap() {
        guard let controller = webView?.configuration.userContentController, let previous = rendererScript else { return }
        let scripts = controller.userScripts
        guard let index = scripts.firstIndex(where: { $0.source == previous.source }) else { return }
        let replacement = rendererBootstrap()
        rendererScript = replacement
        controller.removeAllUserScripts()
        for (position, script) in scripts.enumerated() {
            controller.addUserScript(position == index ? replacement : script)
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        publishSafeAreaTop()
        (bridge?.plugin(withName: "HushhNativeNavigation") as? HushhNativeNavigationPlugin)?.layoutTabBar()
        (bridge?.plugin(withName: "HushhNativeChrome") as? HushhNativeChromePlugin)?.layoutControls()
        (bridge?.plugin(withName: "HushhNativeDock") as? HushhNativeDockPlugin)?.layoutDock()
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        publishSafeAreaTop()
    }

    /// Presentation geometry only. UIKit remains authoritative when WebKit's
    /// CSS env inset is temporarily zero during navigation or keyboard changes.
    private func publishSafeAreaTop() {
        guard isViewLoaded, let webView = webView, let window = view.window else { return }
        // A full-window WebView needs the window's status-bar clearance even
        // when its container reports a different safe area. Subtract the
        // WebView's window position so an already inset viewport stays at zero.
        let inset = NativeWebSafeArea.topInset(for: webView, in: window)
        if inset.isFinite, inset != lastPublishedSafeAreaTop {
            lastPublishedSafeAreaTop = inset
            webView.evaluateJavaScript("document.documentElement.style.setProperty('--app-native-safe-area-top', '\(Double(inset))px')", completionHandler: nil)
        }
        let bottomInset = max(0, window.safeAreaInsets.bottom)
        if bottomInset.isFinite, bottomInset != lastPublishedSafeAreaBottom {
            lastPublishedSafeAreaBottom = bottomInset
            webView.evaluateJavaScript("document.documentElement.style.setProperty('--app-native-safe-area-bottom', '\(Double(bottomInset))px')", completionHandler: nil)
        }
    }

    private func applyNetworkPath(_ path: NWPath) {
        if path.status != .unsatisfied {
            pendingOfflineReport?.cancel()
            pendingOfflineReport = nil
            setNetworkOnline(true)
        } else if networkOnline != false, pendingOfflineReport == nil {
            // Wi-Fi, VPN and wake changes drop the path briefly. Report only a lasting loss.
            let report = DispatchWorkItem { [weak self] in
                self?.pendingOfflineReport = nil
                self?.setNetworkOnline(false)
            }
            pendingOfflineReport = report
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.offlineReportDelay, execute: report)
        }
    }

    private func setNetworkOnline(_ online: Bool) {
        guard networkOnline != online else { return }
        networkOnline = online
        publishNetworkStatus()
    }

    private func publishNetworkStatus() {
        guard let networkOnline, let webView else { return }
        // Publish a connectivity hint only. Requests still determine service availability.
        webView.evaluateJavaScript("""
            (() => {
              const online = \(networkOnline ? "true" : "false");
              const previous = window.__HUSHH_NETWORK_ONLINE__ ?? navigator.onLine;
              window.__HUSHH_NETWORK_ONLINE__ = online;
              if (previous !== online) window.dispatchEvent(new Event(online ? 'online' : 'offline'));
            })()
            """, completionHandler: nil)
    }

    deinit {
        networkMonitor.cancel()
        pendingOfflineReport?.cancel()
        networkForegroundObservers.forEach(NotificationCenter.default.removeObserver)
        #if DEBUG || HUSHH_NATIVE_HISTORY_STUDY
        if let historyQualificationObserver { NotificationCenter.default.removeObserver(historyQualificationObserver) }
        #endif
        nativeTestPollTimer?.invalidate()
        nativeTestPollInFlight = false
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "hushhNativeTest")
    }
    
    override func viewDidLoad() {
        super.viewDidLoad()
        networkMonitor.pathUpdateHandler = { [weak self] path in
            self?.applyNetworkPath(path)
        }
        networkMonitor.start(queue: .main)
        networkForegroundObservers = [
            UIApplication.willEnterForegroundNotification,
            UIApplication.didBecomeActiveNotification,
        ].map { name in
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                guard let self, self.networkOnline != nil else { return }
                self.applyNetworkPath(self.networkMonitor.currentPath)
                self.publishNetworkStatus()
            }
        }

        if let webView = self.webView {
            let forwarder = HushhMainFrameNavigationDelegate(target: webView.navigationDelegate) { [weak self] webView in
                self?.publishNetworkStatus()
                self?.readCommittedDocumentIdentity(from: webView)
            }
            navigationDelegateForwarder = forwarder
            webView.navigationDelegate = forwarder
            let uiForwarder = HushhNativeUIDelegateForwarder(target: webView.uiDelegate)
            uiDelegateForwarder = uiForwarder
            webView.uiDelegate = uiForwarder
            installLaunchCover(over: webView)
            safeAreaObservation = webView.observe(\.isLoading, options: [.new]) { [weak self] webView, _ in
                guard !webView.isLoading else { return }
                DispatchQueue.main.async {
                    self?.lastPublishedSafeAreaTop = nil
                    self?.publishSafeAreaTop()
                }
            }
        }

        // A fresh process starts unshielded. After an inactive transition this
        // host keeps the native cover above the WebView until the resumed
        // document explicitly acknowledges that it is ready to be shown.
        HushhSessionPrivacyShield.shared.attach(to: view)
        HushhSessionPrivacyShield.shared.reloadDocument = { [weak self] in
            self?.webView?.reload()
        }
        
        // Disable bounce effect for stable scrolling (fixes iOS layout bounce)
        if let webView = self.webView {
            webView.scrollView.bounces = false
            webView.scrollView.alwaysBounceVertical = false
            webView.scrollView.alwaysBounceHorizontal = false
            // Keep iOS inset ownership aligned with Capacitor config:
            // ios.contentInset = "never" + app-level safe-area CSS contract.
            webView.scrollView.contentInsetAdjustmentBehavior = .never
            // Disable the native scroll view (mirrors ios.scrollEnabled=false in
            // capacitor.config). Belt-and-suspenders guarantee that iOS never
            // auto-scrolls the WKWebView to reveal a focused input, which would
            // drag the fixed chat overlay under the status bar / keyboard. All
            // app scrolling is done by inner overflow-y containers.
            webView.scrollView.isScrollEnabled = false
            // Mirror ios.allowsLinkPreview=false in capacitor.config.ts directly on
            // the WKWebView so link/image long-presses never show Safari previews.
            HushhNativeWebViewInteractionPolicy.apply(to: webView)
            webView.accessibilityIdentifier = "native-webview"
            print("🔧 [MyViewController] WebView bounce + native scroll disabled for stable fixed-overlay layout")

            if nativeTestConfig.enabled {
                installNativeTestBridge(on: webView)
                startNativeTestPolling(on: webView)
            }
            #if DEBUG || HUSHH_NATIVE_SHELL_QUALIFICATION
            if ProcessInfo.processInfo.arguments.contains("--hushh-vault-layout-diagnostics") {
                vaultLayoutProbe = NativeVaultLayoutProbe(host: view, webView: webView)
            }
            #endif
            #if DEBUG || HUSHH_NATIVE_HISTORY_STUDY
            if ProcessInfo.processInfo.arguments.contains(NativeHistoryQualification.argument) {
                installHistoryQualificationLauncher()
                historyQualificationObserver = NotificationCenter.default.addObserver(
                    forName: HushhSessionPrivacyShield.presentationDidChange, object: nil, queue: .main
                ) { [weak self] _ in self?.presentHistoryQualificationIfAdmitted() }
            }
            #endif
        }
    }

    private func readCommittedDocumentIdentity(from webView: WKWebView) {
        dispatchPrecondition(condition: .onQueue(.main))
        committedDocumentReadGeneration &+= 1
        let generation = committedDocumentReadGeneration
        if let document = committedNativeDocumentId {
            HushhSessionPrivacyShield.shared.retireDocument(document)
        }
        committedNativeDocumentId = nil
        documentAuthorityState = .pending
        // A new Web document has no JavaScript owner to dismiss the outgoing
        // native replicas. Retire them before its identity read can complete.
        (bridge?.plugin(withName: "HushhNativeDrawers") as? HushhNativeDrawersPlugin)?.mainFrameDocumentCommitPendingIdentity()
        (bridge?.plugin(withName: "HushhNativeDock") as? HushhNativeDockPlugin)?.mainFrameDocumentCommitPendingIdentity()
        (bridge?.plugin(withName: "HushhNativeNavigation") as? HushhNativeNavigationPlugin)?.mainFrameDocumentCommitPendingIdentity()
        (bridge?.plugin(withName: "HushhNativeVaultGate") as? NativeVaultGatePlugin)?.mainFrameDocumentCommitPendingIdentity()
        (bridge?.plugin(withName: "HushhNativeChrome") as? HushhNativeChromePlugin)?.mainFrameDocumentCommitPendingIdentity()
        webView.evaluateJavaScript("window.__HUSHH_NATIVE_DOCUMENT_ID__") { [weak self, weak webView] value, error in
            DispatchQueue.main.async {
                guard let self, let webView, webView === self.webView,
                      self.committedDocumentReadGeneration == generation else { return }
                guard let document = value as? String, !document.isEmpty, document.utf16.count <= 128, error == nil else { return }
                self.committedNativeDocumentId = document
                self.documentAuthorityState = .committed(document)
                HushhSessionPrivacyShield.shared.commitDocument(document)
                (self.bridge?.plugin(withName: "HushhNativeVaultGate") as? NativeVaultGatePlugin)?.mainFrameDocumentDidCommit(document)
                (self.bridge?.plugin(withName: "HushhNativeChrome") as? HushhNativeChromePlugin)?
                    .mainFrameDocumentDidCommit(document)
            }
        }
    }

    func authorizesNativeDocument(_ requested: String) -> Bool {
        documentAuthorityState.authorizes(requested) &&
            HushhSessionPrivacyShield.shared.isCommittedDocument(requested)
    }
    
    /// Cold-launch continuity. iOS dismisses LaunchScreen.storyboard when this
    /// controller's first frame commits, but the WKWebView has not painted its
    /// document yet; its backing canvas initially follows the system appearance
    /// until React projects the chosen app theme. A copy of the launch
    /// screen stays over it until the first document finishes loading. That
    /// document opens on its boot surface, which draws the same mark at the same
    /// place and size (components/app-ui/boot-surface.tsx; the WebKit layout
    /// spec holds its ink to the splash's within 1.5 pt), so lifting the cover
    /// changes nothing on screen. The fade matches the privacy shield's release.
    private func installLaunchCover(over webView: WKWebView) {
        let cover = UIImageView(image: UIImage(named: "SplashMark"))
        cover.frame = view.bounds
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        cover.contentMode = .center
        cover.clipsToBounds = true
        cover.backgroundColor = UIColor(named: "SplashBackground")
        cover.isUserInteractionEnabled = false
        cover.isAccessibilityElement = false
        view.addSubview(cover)
        launchCover = cover

        launchCoverObservation = webView.observe(\.isLoading, options: [.new]) { [weak self] webView, _ in
            guard !webView.isLoading else { return }
            DispatchQueue.main.async { self?.removeLaunchCover() }
        }
        // A document that never finishes (offline, a failed load) must not
        // leave the cover up: its own boot surface owns the way out.
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.launchCoverSafetyTimeout) { [weak self] in
            self?.removeLaunchCover()
        }
    }

    private func removeLaunchCover() {
        launchCoverObservation?.invalidate()
        launchCoverObservation = nil
        guard let cover = launchCover else { return }
        launchCover = nil
        UIView.animate(
            withDuration: Self.launchCoverFadeDuration,
            delay: 0,
            options: [.beginFromCurrentState, .curveEaseOut],
            animations: { cover.alpha = 0 },
            completion: { [weak self] _ in
                cover.removeFromSuperview()
                #if DEBUG || HUSHH_NATIVE_HISTORY_STUDY
                self?.presentHistoryQualificationIfAdmitted()
                #endif
            }
        )
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        #if DEBUG || HUSHH_NATIVE_HISTORY_STUDY
        presentHistoryQualificationIfAdmitted()
        #endif
    }

    #if DEBUG || HUSHH_NATIVE_HISTORY_STUDY
    /// Explicit, public-only entry after XCTest preparation or a privacy
    /// retirement. Never automatically resurrect a retired presentation.
    private func installHistoryQualificationLauncher() {
        guard #available(iOS 26.0, *), UIDevice.current.userInterfaceIdiom == .phone else { return }
        // Public recording isolation survives fixture exit and app inactivity.
        // The existing WebView/session remains underneath; this opt-in study
        // never reveals its protected content to an artifact on retirement.
        let landing = UIView(frame: view.bounds)
        landing.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        landing.backgroundColor = .systemBackground
        landing.accessibilityIdentifier = "native-history-public-landing"
        view.addSubview(landing)
        let button = UIButton(type: .system)
        button.setTitle("Open native study", for: .normal)
        button.accessibilityIdentifier = "native-history-qualification-launcher"
        button.backgroundColor = .secondarySystemBackground
        button.layer.cornerRadius = 12
        button.translatesAutoresizingMaskIntoConstraints = false
        button.addTarget(self, action: #selector(openHistoryQualification), for: .touchUpInside)
        landing.addSubview(button)
        NSLayoutConstraint.activate([
            button.centerXAnchor.constraint(equalTo: landing.centerXAnchor),
            button.centerYAnchor.constraint(equalTo: landing.centerYAnchor),
            button.widthAnchor.constraint(equalToConstant: 180),
            button.heightAnchor.constraint(equalToConstant: 44)
        ])
        historyQualificationLauncher = button
    }

    @objc private func openHistoryQualification() {
        guard historyQualification == nil else { return }
        historyQualificationAttempted = false
        presentHistoryQualificationIfAdmitted()
    }

    private func presentHistoryQualificationIfAdmitted() {
        guard #available(iOS 26.0, *), !historyQualificationAttempted,
              NativeHistoryQualification.admits(arguments: ProcessInfo.processInfo.arguments,
                phone: UIDevice.current.userInterfaceIdiom == .phone, supported: true),
              view.window != nil, launchCover == nil, webView?.isLoading == false,
              presentedViewController == nil, UIApplication.shared.applicationState == .active,
              !HushhSessionPrivacyShield.shared.snapshot().shielded else { return }
        historyQualificationAttempted = true
        if let historyQualificationObserver { NotificationCenter.default.removeObserver(historyQualificationObserver) }
        historyQualificationObserver = nil
        let fixture = NativeHistoryQualificationController()
        fixture.onRetired = { [weak self] in
            self?.historyQualification = nil
            self?.historyQualificationLauncher?.isHidden = false
        }
        historyQualification = fixture
        historyQualificationLauncher?.isHidden = true
        view.endEditing(true)
        present(fixture, animated: false) {
            let shield = HushhSessionPrivacyShield.shared
            shield.reassertCover()
            if shield.snapshot().shielded { fixture.retire() }
        }
    }
    #endif

    override open func capacitorDidLoad() {
        super.capacitorDidLoad()
        if let webView { NativeWebMediaLifecycle.shared.attach(webView) }
        if #available(iOS 26.0, *), NativeDrawerQualificationPolicy.experimentalInterfaceAvailable,
           let existing = webView, view === existing {
            view = NativePresentationContainer(webView: existing, basePresentation: .coherentDrawers)
        }
        #if DEBUG
        // Qualification-only; older wrappers and Release retain their current
        // host until composition, touch and physical frame pacing pass.
        if #available(iOS 26.0, *), UIDevice.current.userInterfaceIdiom == .phone,
           HushhNativePresentationPolicy.customControlsEnabled,
           ProcessInfo.processInfo.arguments.contains("--hushh-native-compositor"),
           let existing = webView, view === existing {
            let contentBacked = ProcessInfo.processInfo.arguments.contains("--hushh-native-content-backed")
            view = NativePresentationContainer(webView: existing,
                basePresentation: contentBacked ? .contentBacked : .underlay,
                drawerClipping: ProcessInfo.processInfo.arguments.contains("--hushh-native-drawer-clip"))
        }
        #endif
        
        print("🔌 [MyViewController] Registering all native plugins...")
        print("🔌 [MyViewController] Bridge available: \(bridge != nil)")
        
        // Register all Hushh native plugins
        // These must match the jsName in each plugin's CAPBridgedPlugin protocol
        bridge?.registerPluginInstance(HushhAuthPlugin())
        bridge?.registerPluginInstance(HushhCallingPlugin())
        bridge?.registerPluginInstance(GoogleConnectorAuthPlugin())
        bridge?.registerPluginInstance(HushhVaultPlugin())
        bridge?.registerPluginInstance(HushhConsentPlugin())
        bridge?.registerPluginInstance(KaiPlugin())
        bridge?.registerPluginInstance(HushhSyncPlugin())
        bridge?.registerPluginInstance(HushhSettingsPlugin())
        bridge?.registerPluginInstance(HushhKeystorePlugin())
        bridge?.registerPluginInstance(PersonalKnowledgeModelPlugin())
        bridge?.registerPluginInstance(HushhAccountPlugin())
        bridge?.registerPluginInstance(HushhNotificationsPlugin())
        bridge?.registerPluginInstance(HushhLocationPlugin())
        bridge?.registerPluginInstance(HushhContactsPlugin())
        bridge?.registerPluginInstance(HushhCardScannerPlugin())
        bridge?.registerPluginInstance(HushhInvitationsPlugin())
        bridge?.registerPluginInstance(HushhVoiceInvocationPlugin())
        bridge?.registerPluginInstance(HushhSessionPrivacyPlugin())
        bridge?.registerPluginInstance(HushhNativeNavigationPlugin())
        bridge?.registerPluginInstance(HushhNativeChromePlugin())
        bridge?.registerPluginInstance(HushhNativeDockPlugin())
        bridge?.registerPluginInstance(HushhNativeDrawersPlugin())
        bridge?.registerPluginInstance(NativeVaultGatePlugin())
        bridge?.registerPluginInstance(HushhStreamPlugin())
        bridge?.registerPluginInstance(HushhOAuthReturnPlugin())
        bridge?.registerPluginInstance(HushhPlaidLinkPlugin())
        
        print("✅ [MyViewController] Native plugins registered:")
        print("   - HushhAuth (Google Sign-In)")
        print("   - HushhVault (Encryption + Cloud DB)")
        print("   - HushhConsent (Token Management)")
        print("   - Kai (Agent Kai)")
        print("   - HushhSync (Cloud Sync)")
        print("   - HushhSettings (App Settings)")
        print("   - HushhKeystore (Secure Storage)")
        print("   - PersonalKnowledgeModel (PKM / Domain Data)")
        print("   - HushhAccount (Account Management)")
        print("   - HushhNotifications (Push Token Registration)")
        print("   - HushhLocation (Foreground Location)")
        print("   - HushhContacts (Contact Matching)")
        print("   - HushhVoiceInvocation (Siri voice + generated action handoff)")
        print("   - HushhSessionPrivacy (resume privacy shield)")
        
        // Verify plugins are actually accessible by the bridge
        verifyPluginRegistration()
    }
    
    /// Debug helper to verify plugins are properly registered and accessible
    private func verifyPluginRegistration() {
        print("🔍 [MyViewController] Verifying plugin registration...")
        
        let pluginNames = [
            "HushhAuth",
            "HushhVault", 
            "HushhConsent",
            "Kai",
            "HushhSync",
            "HushhSettings",
            "HushhKeychain",  // Note: jsName is HushhKeychain (not HushhKeystore)
            "PersonalKnowledgeModel",
            "HushhAccount",
            "HushhNotifications",
            "HushhLocation",
            "HushhContacts",
            "HushhInvitations",
            "HushhVoiceInvocation",
            "HushhSessionPrivacy",
            "HushhNativeNavigation",
            "HushhNativeChrome",
            "HushhNativeDock",
            "HushhNativeDrawers",
            "HushhNativeVaultGate",
            "HushhStream",
            "HushhOAuthReturn",
            "HushhPlaidLink"
        ]
        
        for name in pluginNames {
            if let plugin = bridge?.plugin(withName: name) {
                print("   ✅ \(name) found: \(type(of: plugin))")
            } else {
                print("   ❌ \(name) NOT FOUND!")
            }
        }
    }

    private func installNativeTestBridge(on webView: WKWebView) {
        let controller = webView.configuration.userContentController
        controller.removeScriptMessageHandler(forName: "hushhNativeTest")
        controller.add(self, name: "hushhNativeTest")
        controller.addUserScript(
            WKUserScript(
                source: nativeTestConfig.injectedScript,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        controller.addUserScript(
            WKUserScript(
                source: NativeUiTestRunnerScript.source,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )

        let statusLabel = NativeTestStatusLabel(
            frame: .zero,
            showOverlay: nativeTestConfig.showStatusOverlay
        )
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(statusLabel)
        NSLayoutConstraint.activate([
            statusLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            statusLabel.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            statusLabel.widthAnchor.constraint(equalToConstant: 360),
            statusLabel.heightAnchor.constraint(equalToConstant: 22),
        ])
        view.bringSubviewToFront(statusLabel)
        nativeTestStatusLabel = statusLabel
        NativeTestStatusStore.reset()
        let initialStatus = "route=booting;ready=0;marker=\(nativeTestConfig.expectedMarker ?? "");auth=pending;data=booting;error="
        nativeTestStatusLabel?.update(status: initialStatus)
        NativeTestStatusStore.write(initialStatus)
    }

    private func startNativeTestPolling(on webView: WKWebView) {
        nativeTestPollTimer?.invalidate()

        let refresh: () -> Void = { [weak self, weak webView] in
            guard let self = self, let webView = webView else { return }
            guard !self.nativeTestPollInFlight else { return }
            self.nativeTestPollInFlight = true
            webView.evaluateJavaScript(self.nativeTestConfig.statusJavaScript) { result, _ in
                self.nativeTestPollInFlight = false
                guard
                    let raw = result as? String,
                    let data = raw.data(using: .utf8),
                    let json = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any]
                else {
                    self.nativeTestStatusLabel?.update(
                        status: "route=unknown;ready=0;marker=\(self.nativeTestConfig.expectedMarker ?? "");auth=pending;data=booting;error=status_parse"
                    )
                    return
                }

                self.updateNativeTestStatus(from: json)
            }
        }

        refresh()
        nativeTestPollTimer = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: true) { _ in
            refresh()
        }
    }

    private func updateNativeTestStatus(from payload: [String: Any]) {
        func normalizeRoute(_ value: String) -> String {
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed != "/" else { return trimmed.isEmpty ? "/" : trimmed }
            guard var components = URLComponents(string: "https://native-test.local\(trimmed)") else {
                return trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
            }
            if components.path.count > 1 && components.path.hasSuffix("/") {
                components.path = String(components.path.dropLast())
            }
            let pathname = components.path.isEmpty ? "/" : components.path
            let query = components.percentEncodedQuery.map { "?\($0)" } ?? ""
            return "\(pathname)\(query)"
        }

        let route = (payload["route"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let marker = (payload["expectedMarker"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let expectedRoute = (payload["expectedRoute"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let readyState = (payload["readyState"] as? String)?.lowercased() ?? ""
        let authState = (payload["authState"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "pending"
        let dataState = (payload["dataState"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "booting"
        let errorCode = (payload["errorCode"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let testEnabled = (payload["testEnabled"] as? Bool ?? false) ? "1" : "0"
        let autoReviewerLogin = (payload["autoReviewerLogin"] as? Bool ?? false) ? "1" : "0"
        let bridgeBeaconPresent = (payload["bridgeBeaconPresent"] as? Bool ?? false) ? "1" : "0"
        let nativeUiRunnerPresent = (payload["nativeUiRunnerPresent"] as? Bool ?? false) ? "1" : "0"
        let runUiFlows = (payload["runUiFlows"] as? Bool ?? false) ? "1" : "0"
        let uiFlowsStarted = (payload["uiFlowsStarted"] as? Bool ?? false) ? "1" : "0"
        let uiFlowsFailed = (payload["uiFlowsFailed"] as? Bool ?? false) ? "1" : "0"
        let uiFlowBootstrapActive = (payload["uiFlowBootstrapActive"] as? Bool ?? false) ? "1" : "0"
        let activePersona = (payload["activePersona"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let primaryNavPersona = (payload["primaryNavPersona"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let personaSwitchStatus = (payload["personaSwitchStatus"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let personaSwitchErrorClass = NativeTestArtifactSanitizer.errorClass(payload["personaSwitchError"])
        let portfolioImportStartState = (payload["portfolioImportStartState"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let portfolioImportStartStatus = (payload["portfolioImportStartStatus"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let portfolioImportStartRunPresent = ((payload["portfolioImportStartRunId"] as? String)?.isEmpty == false) ? "1" : "0"
        let portfolioImportStartErrorClass = NativeTestArtifactSanitizer.errorClass(payload["portfolioImportStartError"])
        let portfolioStreamState = (payload["portfolioStreamState"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let portfolioStreamRunPresent = ((payload["portfolioStreamRunId"] as? String)?.isEmpty == false) ? "1" : "0"
        let portfolioStreamEventCount = (payload["portfolioStreamEventCount"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let portfolioStreamLastEvent = (payload["portfolioStreamLastEvent"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let portfolioStreamLastSeq = (payload["portfolioStreamLastSeq"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let portfolioStreamLastErrorClass = NativeTestArtifactSanitizer.errorClass(payload["portfolioStreamLastError"])
        let triggerReviewerLoginPresent = (payload["triggerReviewerLoginPresent"] as? Bool ?? false) ? "1" : "0"
        let triggerVaultUnlockPresent = (payload["triggerVaultUnlockPresent"] as? Bool ?? false) ? "1" : "0"
        let vaultPassphraseConfigured = (payload["vaultPassphraseConfigured"] as? Bool ?? false) ? "1" : "0"
        let expectedUserConfigured = (payload["expectedUserConfigured"] as? Bool ?? false) ? "1" : "0"
        let vaultCryptoStage = (payload["vaultCryptoStage"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let vaultCryptoErrorName = (payload["vaultCryptoErrorName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let vaultCryptoSubtleAvailable = (payload["vaultCryptoSubtleAvailable"] as? Bool ?? false) ? "1" : "0"
        let vaultCryptoPassphraseMatchesConfig = (payload["vaultCryptoPassphraseMatchesConfig"] as? Bool ?? false) ? "1" : "0"
        let vaultCryptoPassphraseUtf8Length = (payload["vaultCryptoPassphraseUtf8Length"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let vaultCryptoSaltLength = (payload["vaultCryptoSaltLength"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let vaultCryptoIvLength = (payload["vaultCryptoIvLength"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let vaultCryptoCiphertextLength = (payload["vaultCryptoCiphertextLength"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let vaultBridgeParity = NativeTestDiagnostics.vaultBridgeParity()
        let vaultBridgeParityAvailable = vaultBridgeParity == nil ? "0" : "1"
        let vaultBridgeParityAll = vaultBridgeParity?.allFields == true ? "1" : "0"
        let vaultBridgeWrapperCount = vaultBridgeParity?.wrapperCount == true ? "1" : "0"
        let vaultBridgeEncrypted = vaultBridgeParity?.encryptedVaultKey == true ? "1" : "0"
        let vaultBridgeSalt = vaultBridgeParity?.salt == true ? "1" : "0"
        let vaultBridgeIv = vaultBridgeParity?.iv == true ? "1" : "0"
        let domTestEnabled = (payload["domTestEnabled"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let domAutoReviewerLogin = (payload["domAutoReviewerLogin"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let reviewerButtonFound = (payload["reviewerButtonFound"] as? Bool ?? false) ? "1" : "0"
        let bootstrapState = (payload["bootstrapState"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let bootstrapUserMatchesExpected = payload["bootstrapUserMatchesExpected"] as? Bool
        let bootstrapUidOk = bootstrapUserMatchesExpected.map { $0 ? "1" : "0" } ?? ""
        let bootstrapErrorClass = NativeTestArtifactSanitizer.errorClass(payload["bootstrapErrorClass"])
        // source:uid-prefix, letters, digits, underscore and one colon only.
        let bootstrapDetail = String((payload["bootstrapDetail"] as? String ?? "").unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) || $0 == "_" || $0 == ":" }).prefix(40)
        let jsErrorClass = NativeTestArtifactSanitizer.errorClass(payload["jsErrorClass"])
        let jsRejectionClass = NativeTestArtifactSanitizer.errorClass(payload["jsRejectionClass"])
        let longWait = (payload["longImportWait"] as? Bool ?? false) ? "1" : "0"
        let visible404 = payload["visible404"] as? Bool ?? false
        let uiFlowsComplete = (payload["uiFlowsComplete"] as? Bool ?? false) ? "1" : "0"
        let uiFlowsOk = (payload["uiFlowsOk"] as? Bool ?? false) ? "1" : "0"
        let uiFlowCurrent = (payload["uiFlowCurrent"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let uiFlowStepIndex = (payload["uiFlowStepIndex"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let uiFlowStepType = (payload["uiFlowStepType"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let uiFlowCheckpoint = safeNativeTestLayoutToken(payload["uiFlowCheckpoint"])
        let uiFlowAuditRunId = (payload["uiFlowAuditRunId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let uiFlowAuditPlanDigest = (payload["uiFlowAuditPlanDigest"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let uiFlowLayout = safeNativeTestLayoutToken(payload["uiFlowLayout"])
        let uiFlowErrorClass = NativeTestArtifactSanitizer.errorClass(payload["uiFlowErrorClass"])
        let routeReady = expectedRoute.isEmpty ? true : normalizeRoute(route) == normalizeRoute(expectedRoute)
        let documentReady = readyState == "interactive" || readyState == "complete"
        let markerFound = payload["markerFound"] as? Bool ?? false
        let ready = routeReady && documentReady && markerFound

        let safeRoute = normalizeRoute(route)
        let status = "route=\(safeRoute);ready=\(ready ? "1" : "0");marker=\(marker);auth=\(authState);data=\(dataState);doc=\(readyState);found=\(markerFound ? "1" : "0");routeok=\(routeReady ? "1" : "0");test=\(testEnabled);auto=\(autoReviewerLogin);bridge=\(bridgeBeaconPresent);uirunner=\(nativeUiRunnerPresent);runui=\(runUiFlows);uistarted=\(uiFlowsStarted);uifailed=\(uiFlowsFailed);uiboot=\(uiFlowBootstrapActive);persona=\(activePersona);primary_persona=\(primaryNavPersona);persona_switch=\(personaSwitchStatus);persona_error_class=\(personaSwitchErrorClass);portfolio_start_state=\(portfolioImportStartState);portfolio_start_status=\(portfolioImportStartStatus);portfolio_start_run_present=\(portfolioImportStartRunPresent);portfolio_start_error_class=\(portfolioImportStartErrorClass);portfolio_stream_state=\(portfolioStreamState);portfolio_stream_run_present=\(portfolioStreamRunPresent);portfolio_events=\(portfolioStreamEventCount);portfolio_last_event=\(portfolioStreamLastEvent);portfolio_last_seq=\(portfolioStreamLastSeq);portfolio_stream_error_class=\(portfolioStreamLastErrorClass);trigger=\(triggerReviewerLoginPresent);vault_trigger=\(triggerVaultUnlockPresent);vaultcfg=\(vaultPassphraseConfigured);uidcfg=\(expectedUserConfigured);vault_crypto_stage=\(vaultCryptoStage);vault_crypto_error_class=\(NativeTestArtifactSanitizer.errorClass(vaultCryptoErrorName));vault_crypto_subtle=\(vaultCryptoSubtleAvailable);vault_crypto_passphrase_match=\(vaultCryptoPassphraseMatchesConfig);vault_crypto_passphrase_bytes=\(vaultCryptoPassphraseUtf8Length);vault_crypto_salt_bytes=\(vaultCryptoSaltLength);vault_crypto_iv_bytes=\(vaultCryptoIvLength);vault_crypto_ciphertext_bytes=\(vaultCryptoCiphertextLength);vault_struct_available=\(vaultBridgeParityAvailable);vault_struct=\(vaultBridgeParityAll);vault_struct_wrappers=\(vaultBridgeWrapperCount);vault_struct_encrypted=\(vaultBridgeEncrypted);vault_struct_salt=\(vaultBridgeSalt);vault_struct_iv=\(vaultBridgeIv);domtest=\(domTestEnabled);domauto=\(domAutoReviewerLogin);reviewer=\(reviewerButtonFound);bootstrap=\(bootstrapState);bootstrap_uid_ok=\(bootstrapUidOk);bootstrap_error_class=\(bootstrapErrorClass);bootstrap_detail=\(bootstrapDetail);jserr_class=\(jsErrorClass);jsrej_class=\(jsRejectionClass);long_wait=\(longWait);visible404=\(visible404 ? "1" : "0");ui_complete=\(uiFlowsComplete);ui_ok=\(uiFlowsOk);ui_run=\(uiFlowAuditRunId);ui_plan=\(uiFlowAuditPlanDigest);ui_flow=\(uiFlowCurrent);ui_step=\(uiFlowStepIndex);ui_step_type=\(uiFlowStepType);ui_checkpoint=\(uiFlowCheckpoint);ui_layout=\(uiFlowLayout);ui_error_class=\(uiFlowErrorClass);error_class=\(NativeTestArtifactSanitizer.errorClass(errorCode))"
        nativeTestStatusLabel?.update(status: status)
        NativeTestStatusStore.write(status)
    }

    private func safeNativeTestLayoutToken(_ raw: Any?) -> String {
        let value = String(describing: raw ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.range(of: #"^[A-Za-z0-9_-]{1,120}$"#, options: .regularExpression) != nil else {
            return ""
        }
        return value
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "hushhNativeTest" else {
            return
        }

        guard let payload = message.body as? [String: Any] else {
            nativeTestStatusLabel?.update(
                status: "route=invalid;ready=0;marker=;auth=pending;data=error;error=invalid_payload"
            )
            NativeTestStatusStore.write("route=invalid;ready=0;marker=;auth=pending;data=error;error=invalid_payload")
            return
        }

        if let uiFlowReport = payload["uiFlowReport"] {
            let sanitizedReport = NativeTestArtifactSanitizer.sanitizeReport(uiFlowReport)
            if let data = try? JSONSerialization.data(withJSONObject: sanitizedReport, options: [.prettyPrinted]),
               let json = String(data: data, encoding: .utf8) {
                NativeTestStatusStore.writeUiReport(json)
            }
        }

        updateNativeTestStatus(from: payload)
    }
}
