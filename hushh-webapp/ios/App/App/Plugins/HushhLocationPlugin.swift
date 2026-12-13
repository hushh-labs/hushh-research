import Foundation
import Capacitor
import CoreLocation
import UIKit
import FirebaseAuth

extension Notification.Name {
    /// Posted by native Save My Soul hold/countdown controls at press-start so
    /// CoreLocation warms `manager.location` in parallel with the 2-second hold.
    static let hushhWarmSosLocation = Notification.Name("hushhWarmSosLocation")
}

/**
 * HushhLocationPlugin - foreground capture and permission-gated background sharing.
 *
 * Foreground coordinates return to the local web layer. Opted-in background
 * sharing encrypts on-device and publishes only to the configured backend.
 */
@objc(HushhLocationPlugin)
public class HushhLocationPlugin: CAPPlugin, CAPBridgedPlugin, CLLocationManagerDelegate {

    public let identifier = "HushhLocationPlugin"
    public let jsName = "HushhLocation"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getPermissionState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestLocationPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAppSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openNotificationSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openLocationSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCurrentPosition", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "watchPosition", returnType: CAPPluginReturnCallback),
        CAPPluginMethod(name: "clearWatch", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestAlwaysAuthorization", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startBackgroundShare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopBackgroundShare", returnType: CAPPluginReturnPromise)
    ]

    private let manager = CLLocationManager()
    private var pendingPermissionCall: CAPPluginCall?
    private var pendingLocationCall: CAPPluginCall?
    private var pendingLocationTimeout: DispatchWorkItem?
    // Active continuous-tracking watches keyed by the id returned to JS. The
    // CLLocationManager is shared, so a single startUpdatingLocation stream
    // fans out to every saved callback call below. Foreground-only.
    private var watchCalls: [String: CAPPluginCall] = [:]
    private var pendingWatchStartCall: CAPPluginCall?
    private var backgroundOwnerUid: String?
    private var authListener: AuthStateDidChangeListenerHandle?
    private var warmLocationObserver: NSObjectProtocol?
    private lazy var backgroundPublisher: BackgroundLocationPublisher = BackgroundLocationPublisher(onStop: { [weak self] in
        self?.onMain {
            guard let self else { return }
            self.stopUpdatingIfIdle()
            guard !self.backgroundPublisher.isActive else { return }
            self.notifyListeners("backgroundShareStopped", data: [:])
        }
    })

    /// Serialize all CLLocationManager and mutable dictionary/call-slot access
    /// onto the main thread so concurrent Capacitor plugin calls cannot race.
    private func onMain(_ block: @escaping () -> Void) {
        if Thread.isMainThread {
            block()
        } else {
            DispatchQueue.main.async(execute: block)
        }
    }

    public override func load() {
        onMain {
            self.manager.delegate = self
            self.manager.desiredAccuracy = kCLLocationAccuracyBest
            // Keep background location updates off until background sharing is
            // explicitly started so idle sessions never drain battery or hold
            // an active blue background indicator.
            self.manager.allowsBackgroundLocationUpdates = false
            self.manager.pausesLocationUpdatesAutomatically = true
            self.authListener = HushhFirebaseIdentity.auth.addStateDidChangeListener { [weak self] _, user in
                self?.onMain {
                    guard let self, let owner = self.backgroundOwnerUid, user?.uid != owner else { return }
                    self.backgroundPublisher.stop()
                }
            }
            self.warmLocationObserver = NotificationCenter.default.addObserver(
                forName: .hushhWarmSosLocation,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.warmLocationIfAuthorized()
            }
        }
    }

    deinit {
        if let authListener { HushhFirebaseIdentity.auth.removeStateDidChangeListener(authListener) }
        if let warmLocationObserver { NotificationCenter.default.removeObserver(warmLocationObserver) }
    }

    /// Quietly asks CoreLocation for a fresh fix while the user holds the native
    /// Save My Soul control. Never prompts for permission and never clobbers an
    /// active JS `getCurrentPosition` call; when a fix lands, `manager.location`
    /// is warm so the post-hold `getCurrentPosition` resolves immediately.
    private func warmLocationIfAuthorized() {
        guard CLLocationManager.locationServicesEnabled() else { return }
        switch manager.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse:
            break
        default:
            return
        }
        guard pendingLocationCall == nil else { return }
        if
            let cached = manager.location,
            cached.horizontalAccuracy >= 0,
            abs(cached.timestamp.timeIntervalSinceNow) <= 25
        {
            return
        }
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.requestLocation()
    }

    @objc func getPermissionState(_ call: CAPPluginCall) {
        onMain {
            call.resolve(self.permissionPayload())
        }
    }

    @objc func requestLocationPermission(_ call: CAPPluginCall) {
        onMain {
            switch self.manager.authorizationStatus {
            case .authorizedAlways, .authorizedWhenInUse, .denied, .restricted:
                call.resolve(self.permissionPayload())
            case .notDetermined:
                self.pendingPermissionCall = call
                self.manager.requestWhenInUseAuthorization()
            @unknown default:
                call.resolve(self.permissionPayload())
            }
        }
    }

    @objc func requestAlwaysAuthorization(_ call: CAPPluginCall) {
        onMain {
            switch self.manager.authorizationStatus {
            case .authorizedAlways, .denied, .restricted:
                call.resolve(self.permissionPayload())
            case .authorizedWhenInUse, .notDetermined:
                // iOS shows the "Always Allow" upgrade prompt only from a
                // WhenInUse-or-notDetermined state. Resolve with the current payload
                // once auth settles; JS re-reads state via getPermissionState.
                self.pendingPermissionCall = call
                self.manager.requestAlwaysAuthorization()
            @unknown default:
                call.resolve(self.permissionPayload())
            }
        }
    }

    @objc func openAppSettings(_ call: CAPPluginCall) {
        openAppSettingsPage(call)
    }

    @objc func openNotificationSettings(_ call: CAPPluginCall) {
        let rawUrl: String
        if #available(iOS 16.0, *) {
            rawUrl = UIApplication.openNotificationSettingsURLString
        } else {
            rawUrl = UIApplication.openSettingsURLString
        }
        guard let settingsUrl = URL(string: rawUrl) ?? URL(string: UIApplication.openSettingsURLString) else {
            call.reject("Notification settings are unavailable on this device.")
            return
        }

        DispatchQueue.main.async {
            UIApplication.shared.open(settingsUrl, options: [:]) { opened in
                if opened {
                    call.resolve([
                        "opened": true,
                        "sourcePlatform": "ios"
                    ])
                    return
                }
                if rawUrl != UIApplication.openSettingsURLString,
                   let fallbackUrl = URL(string: UIApplication.openSettingsURLString) {
                    UIApplication.shared.open(fallbackUrl, options: [:]) { fallbackOpened in
                        call.resolve([
                            "opened": fallbackOpened,
                            "sourcePlatform": "ios"
                        ])
                    }
                } else {
                    call.resolve([
                        "opened": false,
                        "sourcePlatform": "ios"
                    ])
                }
            }
        }
    }

    @objc func openLocationSettings(_ call: CAPPluginCall) {
        openAppSettingsPage(call)
    }

    private func openAppSettingsPage(_ call: CAPPluginCall) {
        guard let settingsUrl = URL(string: UIApplication.openSettingsURLString) else {
            call.reject("Location settings are unavailable on this device.")
            return
        }

        DispatchQueue.main.async {
            UIApplication.shared.open(settingsUrl, options: [:]) { opened in
                call.resolve([
                    "opened": opened,
                    "sourcePlatform": "ios"
                ])
            }
        }
    }

    @objc func getCurrentPosition(_ call: CAPPluginCall) {
        onMain {
            guard CLLocationManager.locationServicesEnabled() else {
                call.reject("Location services are unavailable on this device.")
                return
            }

            self.manager.desiredAccuracy = (call.getBool("enableHighAccuracy") ?? true)
                ? kCLLocationAccuracyBest
                : kCLLocationAccuracyHundredMeters

            switch self.manager.authorizationStatus {
            case .authorizedAlways, .authorizedWhenInUse:
                self.requestOneShotLocation(call)
            case .notDetermined:
                if
                    let existing = self.pendingLocationCall,
                    existing.callbackId != call.callbackId
                {
                    self.clearPendingLocationCall()?.reject(
                        "A newer location request replaced this request."
                    )
                }
                self.pendingLocationCall = call
                self.manager.requestWhenInUseAuthorization()
            case .denied, .restricted:
                call.reject("Location permission was not granted.")
            @unknown default:
                call.reject("Location permission state is unavailable.")
            }
        }
    }

    /// How old a cached fix may be before we insist on a fresh one. Matches the
    /// Android plugin's `getLastKnownLocation` window and the web plugin's
    /// last-resort reader exactly, and stays well under the 60s the backend
    /// allows between capture and confirmation — so a fix accepted here still
    /// passes the server's freshness check and still says where the user is.
    private static let cachedFixMaxAgeSeconds: TimeInterval = 30

    private func requestOneShotLocation(_ call: CAPPluginCall) {
        if
            let existing = pendingLocationCall,
            existing.callbackId != call.callbackId
        {
            clearPendingLocationCall()?.reject(
                "A newer location request replaced this request."
            )
        }

        // iOS was the only platform that always waited for a NEW fix. Android
        // and web both resolve from a recent cached one first, and CoreLocation
        // is already holding a good position whenever a watch is running or the
        // app was recently foregrounded -- so `requestLocation()` spent one to
        // three seconds rediscovering a coordinate we had the whole time.
        if
            let cached = manager.location,
            cached.horizontalAccuracy >= 0,
            abs(cached.timestamp.timeIntervalSinceNow) <= HushhLocationPlugin.cachedFixMaxAgeSeconds
        {
            pendingLocationTimeout?.cancel()
            pendingLocationTimeout = nil
            pendingLocationCall = nil
            call.resolve(locationPayload(cached))
            return
        }

        pendingLocationTimeout?.cancel()
        pendingLocationCall = call
        let timeoutMs = max(3_000, min(call.getInt("timeoutMs") ?? 15_000, 30_000))
        let callbackId = call.callbackId
        let timeout = DispatchWorkItem { [weak self] in
            guard
                let self,
                let pending = self.pendingLocationCall,
                pending.callbackId == callbackId
            else { return }
            self.pendingLocationCall = nil
            self.pendingLocationTimeout = nil
            pending.reject("Precise location unavailable before timeout.")
        }
        pendingLocationTimeout = timeout
        DispatchQueue.main.asyncAfter(
            deadline: .now() + .milliseconds(timeoutMs),
            execute: timeout
        )
        manager.requestLocation()
    }

    /// Reused on the main thread for every location payload to avoid per-fix
    /// formatter allocations and preserve millisecond precision matching Android & JS.
    private let isoFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    /// The single shape a CLLocation is handed to JS in. Shared by the cached
    /// fast path, the one-shot delegate callback, and every active watch, so
    /// they can never drift apart.
    private func locationPayload(_ location: CLLocation) -> [String: Any] {
        // The explicit annotation is load-bearing rather than stylistic: the
        // `accuracyM` ternary yields Double on one branch and NSNull on the
        // other, and those only unify once something supplies `Any` as the
        // contextual type. This is the exact form that already compiles below.
        let payload: [String: Any] = [
            "latitude": location.coordinate.latitude,
            "longitude": location.coordinate.longitude,
            "accuracyM": location.horizontalAccuracy >= 0 ? location.horizontalAccuracy : NSNull(),
            "capturedAt": isoFormatter.string(from: location.timestamp),
            "sourcePlatform": "ios"
        ]
        return payload
    }

    private func clearPendingLocationCall() -> CAPPluginCall? {
        pendingLocationTimeout?.cancel()
        pendingLocationTimeout = nil
        let call = pendingLocationCall
        pendingLocationCall = nil
        return call
    }

    @objc func watchPosition(_ call: CAPPluginCall) {
        onMain {
            guard CLLocationManager.locationServicesEnabled() else {
                call.reject("Location services are unavailable on this device.")
                return
            }

            self.manager.desiredAccuracy = (call.getBool("enableHighAccuracy") ?? true)
                ? kCLLocationAccuracyBest
                : kCLLocationAccuracyHundredMeters

            switch self.manager.authorizationStatus {
            case .authorizedAlways, .authorizedWhenInUse:
                self.startWatch(call)
            case .notDetermined:
                self.pendingWatchStartCall = call
                self.manager.requestWhenInUseAuthorization()
            case .denied, .restricted:
                call.reject("Location permission was not granted.")
            @unknown default:
                call.reject("Location permission state is unavailable.")
            }
        }
    }

    @objc func clearWatch(_ call: CAPPluginCall) {
        onMain {
            guard let id = call.getString("id"), !id.isEmpty else {
                call.reject("A watch id is required to clear a location watch.")
                return
            }
            if let watchCall = self.watchCalls.removeValue(forKey: id) {
                self.bridge?.releaseCall(watchCall)
            }
            self.stopUpdatingIfIdle()
            call.resolve()
        }
    }

    private static func validatedPrecision(_ raw: String?) -> String {
        switch raw {
        case "approximate":
            return "approximate"
        case "city":
            return "city"
        default:
            return "precise"
        }
    }

    private static func validatedPublicationContext(_ raw: String?) -> String {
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

    @objc func startBackgroundShare(_ call: CAPPluginCall) {
        onMain {
            self.backgroundPublisher.stop(notify: false)
            self.stopUpdatingIfIdle()
            guard self.manager.authorizationStatus == .authorizedAlways else {
                call.resolve(["started": false, "reason": "always-permission-required"])
                return
            }
            guard
                let token = call.getString("vaultOwnerToken"),
                !token.isEmpty,
                let ownerUid = HushhFirebaseIdentity.auth.currentUser?.uid,
                let base = call.getString("backendBaseUrl"),
                let destination = URLComponents(string: base),
                destination.scheme == "https", destination.user == nil, destination.password == nil,
                destination.query == nil, destination.fragment == nil,
                HushhProxyClient.normalizeBackendUrl(base) == HushhProxyClient.resolveBackendUrl(
                    call: call, plugin: self, jsName: self.jsName, allowCallOverride: false),
                let rawGrants = call.getArray("grants") as? [[String: Any]]
            else {
                call.resolve(["started": false, "reason": "invalid-session"])
                return
            }
            let sessionPrecision = Self.validatedPrecision(call.getString("precision"))
            let sessionContext = Self.validatedPublicationContext(call.getString("publicationContext"))
            let grants: [BackgroundShareGrantNative] = rawGrants.compactMap { g in
                guard
                    let grantId = g["grantId"] as? String,
                    let keyId = g["recipientKeyId"] as? String,
                    let jwk = g["recipientPublicKeyJwk"] as? [String: Any]
                else { return nil }
                if let rawExpiry = g["expiresAtMs"] {
                    guard let expiry = rawExpiry as? Double, expiry.isFinite,
                          expiry > Date().timeIntervalSince1970 * 1000 else { return nil }
                }
                let grantPrecision = (g["precision"] as? String).map { Self.validatedPrecision($0) }
                let grantContext = (g["publicationContext"] as? String).map { Self.validatedPublicationContext($0) }
                return BackgroundShareGrantNative(
                    grantId: grantId,
                    recipientKeyId: keyId,
                    recipientPublicKeyJwk: jwk,
                    expiresAtMs: g["expiresAtMs"] as? Double,
                    precision: grantPrecision,
                    publicationContext: grantContext
                )
            }
            guard !grants.isEmpty else {
                call.resolve(["started": false, "reason": "no-grants"])
                return
            }
            let session = BackgroundShareSessionNative(
                vaultOwnerToken: token,
                backendBaseUrl: base,
                grants: grants,
                minMoveMeters: call.getDouble("minMoveMeters") ?? 25,
                minIntervalMs: call.getDouble("minIntervalMs") ?? 8000,
                precision: sessionPrecision,
                publicationContext: sessionContext
            )
            self.backgroundPublisher.start(session: session)
            self.backgroundOwnerUid = ownerUid
            self.manager.allowsBackgroundLocationUpdates = true
            self.manager.pausesLocationUpdatesAutomatically = false
            self.manager.startUpdatingLocation()
            call.resolve(["started": true])
        }
    }

    @objc func stopBackgroundShare(_ call: CAPPluginCall) {
        onMain {
            self.backgroundPublisher.stop(notify: false)
            self.backgroundOwnerUid = nil
            self.stopUpdatingIfIdle()
            call.resolve()
        }
    }

    private func startWatch(_ call: CAPPluginCall) {
        // Keep the call alive so the callback channel can fire on every fix. The
        // resolved point becomes the JS callback's first arg; a reject becomes
        // the second (error) arg, matching the web shim's (point, error) shape.
        call.keepAlive = true
        bridge?.saveCall(call)
        watchCalls[call.callbackId] = call
        manager.startUpdatingLocation()
    }

    private func notifyWatchesSuccess(_ point: [String: Any]) {
        for watchCall in watchCalls.values {
            watchCall.resolve(point)
        }
    }

    private func stopUpdatingIfIdle() {
        onMain {
            if !self.backgroundPublisher.isActive {
                self.manager.allowsBackgroundLocationUpdates = false
                self.manager.pausesLocationUpdatesAutomatically = true
            }
            if self.watchCalls.isEmpty && self.pendingLocationCall == nil && !self.backgroundPublisher.isActive {
                self.manager.stopUpdatingLocation()
            }
        }
    }

    private func failWatches(_ message: String) {
        guard !watchCalls.isEmpty else { return }
        // A fatal location error ends every active watch; JS receives it as the
        // callback's error arg and can decide whether to restart tracking.
        for (id, watchCall) in watchCalls {
            watchCall.reject(message)
            bridge?.releaseCall(watchCall)
            watchCalls.removeValue(forKey: id)
        }
        stopUpdatingIfIdle()
    }

    private func permissionPayload() -> [String: Any] {
        let locationServicesEnabled = CLLocationManager.locationServicesEnabled()
        let state: String
        switch manager.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse:
            state = locationServicesEnabled ? "granted" : "unavailable"
        case .notDetermined:
            state = "prompt"
        case .denied:
            state = "denied"
        case .restricted:
            state = "restricted"
        @unknown default:
            state = "unavailable"
        }

        let precise: Bool?
        if #available(iOS 14.0, *) {
            precise = manager.accuracyAuthorization == .fullAccuracy
        } else {
            precise = true
        }

        return [
            "state": state,
            "precise": precise as Any,
            "background": backgroundStatus(),
            "locationServicesEnabled": locationServicesEnabled
        ]
    }

    private func backgroundStatus() -> String {
        switch manager.authorizationStatus {
        case .authorizedAlways:
            return "available"
        case .authorizedWhenInUse:
            return "foreground-only"
        case .restricted:
            return "restricted"
        default:
            return "unavailable"
        }
    }

    public func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.locationManagerDidChangeAuthorization(manager)
            }
            return
        }
        if manager.authorizationStatus != .authorizedAlways {
            backgroundPublisher.stop()
        }
        if let permissionCall = pendingPermissionCall {
            pendingPermissionCall = nil
            permissionCall.resolve(permissionPayload())
            return
        }

        if let watchStartCall = pendingWatchStartCall {
            switch manager.authorizationStatus {
            case .authorizedAlways, .authorizedWhenInUse:
                pendingWatchStartCall = nil
                startWatch(watchStartCall)
                return
            case .denied, .restricted:
                pendingWatchStartCall = nil
                watchStartCall.reject("Location permission was not granted.")
                return
            case .notDetermined:
                return
            @unknown default:
                pendingWatchStartCall = nil
                watchStartCall.reject("Location permission state is unavailable.")
                return
            }
        }

        // A revocation that lands while a watch is already running answers none
        // of the pending calls above, so it used to fall straight through the
        // guard below and return. CoreLocation just stops delivering and JS is
        // never told: the last known point stays on the map and the Location
        // switch stays ON for someone the OS has already cut off. Every active
        // watch has to hear about it, and it has to hear it in the same words
        // the start path uses so isLocationPermissionDeniedError() matches on
        // the JS side. failWatches is a no-op when nothing is watching.
        switch manager.authorizationStatus {
        case .denied, .restricted:
            failWatches("Location permission was not granted.")
        default:
            break
        }

        guard let call = pendingLocationCall else { return }

        switch manager.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse:
            requestOneShotLocation(call)
        case .denied, .restricted:
            clearPendingLocationCall()?.reject(
                "Location permission was not granted."
            )
        case .notDetermined:
            break
        @unknown default:
            clearPendingLocationCall()?.reject(
                "Location permission state is unavailable."
            )
        }
    }

    public func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.locationManager(manager, didUpdateLocations: locations)
            }
            return
        }
        guard let location = locations.last else {
            if pendingLocationCall != nil {
                clearPendingLocationCall()?.reject(
                    "Precise location unavailable."
                )
            }
            return
        }

        let payload = locationPayload(location)

        // One-shot getCurrentPosition resolves and clears its single call.
        if let call = clearPendingLocationCall() {
            call.resolve(payload)
        }

        // Continuous watches keep firing on every subsequent fix.
        notifyWatchesSuccess(payload)

        // Background publisher (if active) encrypts + POSTs each fix natively.
        if backgroundPublisher.isActive {
            backgroundPublisher.handle(location: location)
        }
    }

    public func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.locationManager(manager, didFailWithError: error)
            }
            return
        }
        let message = "Precise location unavailable: \(error.localizedDescription)"
        // kCLErrorLocationUnknown is TRANSIENT. CoreLocation is saying "not
        // right now", it keeps trying on its own, and Apple's guidance is to
        // wait it out. Ending the watch on it meant failWatches() released every
        // saved call and called stopUpdatingLocation(), so a single blip — a
        // lift, a tunnel, a moment indoors — permanently stopped live sharing
        // until the person toggled Location off and on again. Watches and the
        // one-shot both stay alive until a fix or the bounded timeout.
        if let locationError = error as? CLError,
           locationError.code == .locationUnknown {
            return
        }
        if let call = clearPendingLocationCall() {
            call.reject(message)
        }
        failWatches(message)
    }
}
