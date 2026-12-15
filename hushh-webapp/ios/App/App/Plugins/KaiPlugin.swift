import UIKit
import Capacitor

/** Pure, bounded classifier for native streaming HTTP failures. */
struct KaiStreamLifecycleErrorClassifier {
    static let maxStreamErrorBodyBytes = 16 * 1024

    private static let lifecycleStatuses: [String: Int] = [
        "AUTH_ACCOUNT_NOT_FOUND": 401,
        "AUTH_ACCOUNT_DELETION_IN_PROGRESS": 423,
        "AUTH_ACCOUNT_STATUS_UNAVAILABLE": 503,
    ]

    static func bridgeCode(statusCode: Int, body: String) -> String {
        let bodyData = body.data(using: .utf8) ?? Data()
        let payload: Any? = (!bodyData.isEmpty && bodyData.count <= maxStreamErrorBodyBytes)
            ? try? JSONSerialization.jsonObject(with: bodyData, options: [.fragmentsAllowed])
            : nil

        if let payload {
            var remainingNodes = 64
            if let code = lifecycleCode(
                in: payload,
                depth: 0,
                remainingNodes: &remainingNodes
            ), lifecycleStatuses[code] == statusCode {
                return code
            }
        }

        guard statusCode == 401 || statusCode == 403 else {
            return "HUSHH_HTTP_\(statusCode)"
        }

        // A bare 401/403 can also be an ordinary feature/permission refusal
        // after a valid owner check (e.g. a disabled connector). Only an
        // explicit invalid-owner code or message should clear Vault custody,
        // mirroring the web classifier (`classifyVaultOwnerAuthFailure`).
        if let payload {
            var remainingNodes = 64
            if containsExactString(
                "AUTH_VAULT_OWNER_INVALID",
                in: payload,
                depth: 0,
                remainingNodes: &remainingNodes
            ) {
                return "AUTH_VAULT_OWNER_INVALID"
            }
        }
        if carriesVaultOwnerInvalidTextMarker(payload: payload, rawBody: body) {
            return "AUTH_VAULT_OWNER_INVALID"
        }
        return "HUSHH_HTTP_\(statusCode)"
    }

    private static func lifecycleCode(
        in value: Any,
        depth: Int,
        remainingNodes: inout Int
    ) -> String? {
        guard depth <= 6, remainingNodes > 0 else { return nil }
        remainingNodes -= 1

        if let code = value as? String,
           lifecycleStatuses[code] != nil {
            return code
        }
        if let object = value as? [String: Any] {
            for child in object.values.prefix(32) {
                if let code = lifecycleCode(
                    in: child,
                    depth: depth + 1,
                    remainingNodes: &remainingNodes
                ) {
                    return code
                }
            }
        } else if let array = value as? [Any] {
            for child in array.prefix(32) {
                if let code = lifecycleCode(
                    in: child,
                    depth: depth + 1,
                    remainingNodes: &remainingNodes
                ) {
                    return code
                }
            }
        }
        return nil
    }

    private static func containsExactString(
        _ target: String,
        in value: Any,
        depth: Int,
        remainingNodes: inout Int
    ) -> Bool {
        guard depth <= 6, remainingNodes > 0 else { return false }
        remainingNodes -= 1

        if let text = value as? String {
            return text == target
        }
        if let object = value as? [String: Any] {
            for child in object.values.prefix(32) {
                if containsExactString(target, in: child, depth: depth + 1, remainingNodes: &remainingNodes) {
                    return true
                }
            }
        } else if let array = value as? [Any] {
            for child in array.prefix(32) {
                if containsExactString(target, in: child, depth: depth + 1, remainingNodes: &remainingNodes) {
                    return true
                }
            }
        }
        return false
    }

    /// Response text fragments that mean the vault-owner token itself is
    /// invalid, mirroring the web classifier (`classifyVaultOwnerAuthFailure`).
    private static let vaultOwnerInvalidTextMarkers = [
        "token has been revoked",
        "invalid token",
        "token validation failed",
    ]

    private static func carriesVaultOwnerInvalidTextMarker(payload: Any?, rawBody: String) -> Bool {
        var reason: String?
        if let object = payload as? [String: Any] {
            reason =
                (object["error"] as? String) ??
                (object["detail"] as? String) ??
                (object["details"] as? String)
        }
        let text = (reason ?? rawBody).lowercased()
        return vaultOwnerInvalidTextMarkers.contains { text.contains($0) }
    }
}

/**
 * Kai Plugin - iOS Implementation
 * 
 * Native plugin for Agent Kai stock analysis.
 * Makes HTTP calls to backend from native code.
 * 
 * Authentication:
 * - All consent-gated operations use VAULT_OWNER token
 * - Token proves both identity (user_id) and consent (vault unlocked)
 * - Firebase is only used for bootstrap (issuing VAULT_OWNER token)
 * 
 * Aligned with Android KaiPlugin implementation for consistent behavior.
 */

@objc(KaiPlugin)
public class KaiPlugin: CAPPlugin, CAPBridgedPlugin, URLSessionDataDelegate {
    
    private let TAG = "KaiPlugin"
    
    // MARK: - CAPBridgedPlugin Protocol (MUST be declared before any other properties)
    public let identifier = "KaiPlugin"
    public let jsName = "Kai"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "grantConsent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "analyze", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "importPortfolio", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "analyzePortfolioLosers", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "streamPortfolioImport", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "streamPortfolioImportRun", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "streamPortfolioAnalyzeLosers", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "streamKaiAnalysis", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelKaiAnalysisStream", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "chat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getInitialChatState", returnType: CAPPluginReturnPromise)
    ]
    
    private final class WeakKaiStreamSessionDelegate: NSObject, URLSessionDataDelegate {
        weak var owner: KaiPlugin?
        init(owner: KaiPlugin) {
            self.owner = owner
        }
        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            owner?.urlSession(session, dataTask: dataTask, didReceive: data)
        }
        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            owner?.urlSession(session, task: task, didCompleteWithError: error)
        }
    }

    // URLSession with HTTP/2 connection pooling and timeouts matching Android
    private lazy var urlSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 150  // Match Android readTimeout
        config.timeoutIntervalForResource = 170 // Match Android callTimeout
        config.httpMaximumConnectionsPerHost = 6
        config.allowsExpensiveNetworkAccess = true
        return URLSession(configuration: config)
    }()

    private var activeSharedStreamSession: URLSession?

    // Shared streaming URLSession: preserves HTTP/2 and TLS session reuse across
    // portfolio import and stock analysis streams without retaining KaiPlugin strongly.
    private lazy var sharedStreamSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 180
        config.timeoutIntervalForResource = 3600
        config.httpMaximumConnectionsPerHost = 6
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.allowsExpensiveNetworkAccess = true
        let created = URLSession(
            configuration: config,
            delegate: WeakKaiStreamSessionDelegate(owner: self),
            delegateQueue: nil
        )
        activeSharedStreamSession = created
        return created
    }()

    deinit {
        activeSharedStreamSession?.invalidateAndCancel()
    }
    
    // Streaming: thread-safe state protected by streamStateLock across Capacitor and URLSession queues
    private let streamStateLock = NSLock()
    private var streamCall: CAPPluginCall?
    private var streamBuffer = ""
    private var streamUtf8Carry = Data()
    private var streamErrorBodyExceededLimit = false
    private var streamTask: URLSessionDataTask?
    private var activeStreamKind: String = "portfolio"

    /// Decode complete UTF-8 scalar prefix while carrying up to 3 trailing continuation lead bytes across packets.
    private static func decodeStreamingUtf8Chunk(_ incoming: Data, carry: inout Data, flush: Bool = false) -> String {
        var combined = carry
        combined.append(incoming)
        carry.removeAll(keepingCapacity: true)
        if combined.isEmpty {
            return ""
        }
        if flush {
            return String(decoding: combined, as: UTF8.self)
        }
        if let exact = String(data: combined, encoding: .utf8) {
            return exact
        }
        let maxTrailing = min(3, combined.count)
        if maxTrailing > 0 {
            for trim in 1...maxTrailing {
                let prefixCount = combined.count - trim
                if prefixCount == 0 {
                    carry = combined
                    return ""
                }
                let prefix = combined.prefix(prefixCount)
                if let validPrefix = String(data: prefix, encoding: .utf8) {
                    carry = Data(combined.suffix(trim))
                    return validPrefix
                }
            }
        }
        return String(decoding: combined, as: UTF8.self)
    }
    
    // MARK: - Configuration
    
    private func getBackendUrl(_ call: CAPPluginCall) -> String {
        let url = HushhProxyClient.resolveBackendUrl(
            call: call,
            plugin: self,
            jsName: jsName
        )
        print("[\(TAG)] 🌐 Resolved backendUrl: \(url)")
        return url
    }
    
    // MARK: - Plugin Methods
    
    @objc func grantConsent(_ call: CAPPluginCall) {
        print("[\(TAG)] 🔍 grantConsent called")
        guard let userId = call.getString("userId"),
              let scopes = call.getArray("scopes", String.self) else {
            print("[\(TAG)] ❌ Missing required parameters: userId, scopes")
            call.reject("Missing required parameters: userId, scopes")
            return
        }

        // Bootstrap route: backend requires Firebase ID token (NOT VAULT_OWNER).
        guard let authToken = call.getString("authToken"), !authToken.isEmpty else {
            call.reject("Missing authToken (Firebase ID token) for grantConsent")
            return
        }
        let backendUrl = getBackendUrl(call)
        let urlStr = "\(backendUrl)/api/kai/consent/grant"
        print("[\(TAG)] 🌐 URL: \(urlStr)")
        
        guard let url = URL(string: urlStr) else {
            call.reject("Invalid URL: \(urlStr)")
            return
        }
        
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")

        request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        
        let body: [String: Any] = [
            "user_id": userId,
            "scopes": scopes
        ]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        
        urlSession.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            
            if let error = error {
                let errorMsg = "Network error: \(error.localizedDescription) | backendUrl: \(backendUrl)"
                print("[\(self.TAG)] ❌ \(errorMsg)")
                call.reject(errorMsg)
                return
            }
            
            if let httpResponse = response as? HTTPURLResponse {
                print("[\(self.TAG)] 📡 Response status: \(httpResponse.statusCode)")
                if !(200...299).contains(httpResponse.statusCode) {
                    let bodyStr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "no body"
                    let truncatedBody = bodyStr.count > 200 ? String(bodyStr.prefix(200)) + "..." : bodyStr
                    let errorMsg = "HTTP Error \(httpResponse.statusCode) | backendUrl: \(backendUrl) | body: \(truncatedBody)"
                    print("[\(self.TAG)] ❌ \(errorMsg)")
                    call.reject(errorMsg)
                    return
                }
            }
            
            guard let data = data else {
                print("[\(self.TAG)] ❌ No data received")
                call.reject("No data received")
                return
            }
            
            do {
                if let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    // Normalize response shape to match TS contract:
                    // Promise<{ token: string; expires_at: string }>
                    if let tokens = json["tokens"] as? [String: Any] {
                        let token =
                            (tokens["agent.kai.analyze"] as? String) ??
                            (tokens.values.first as? String) ??
                            ""
                        let expiresAt = (json["expires_at"] as? String) ?? ""
                        call.resolve(["token": token, "expires_at": expiresAt])
                    } else if let token = json["token"] as? String, let expiresAt = json["expires_at"] as? String {
                        call.resolve(["token": token, "expires_at": expiresAt])
                    } else {
                        print("[\(self.TAG)] ✅ grantConsent success (unrecognized shape): \(json.keys)")
                        call.resolve(json)
                    }
                } else if let array = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
                    print("[\(self.TAG)] ✅ grantConsent success (Array)")
                    call.resolve(["data": array])
                } else {
                    print("[\(self.TAG)] ❌ Invalid response format")
                    call.reject("Invalid response format")
                }
            } catch {
                print("[\(self.TAG)] ❌ JSON parsing error: \(error.localizedDescription)")
                call.reject("JSON parsing error: \(error.localizedDescription)")
            }
        }.resume()
    }
    
    @objc func analyze(_ call: CAPPluginCall) {
        print("[\(TAG)] 🔍 analyze called")
        guard let userId = call.getString("userId"),
              let ticker = call.getString("ticker"),
              let consentToken = call.getString("consentToken"),
              let riskProfile = call.getString("riskProfile"),
              let processingMode = call.getString("processingMode") else {
            print("[\(TAG)] ❌ Missing required parameters")
            call.reject("Missing required parameters")
            return
        }
        
        // Consent-gated: requires VAULT_OWNER token
        guard let vaultOwnerToken = call.getString("vaultOwnerToken"), !vaultOwnerToken.isEmpty else {
            call.reject("Missing required parameter: vaultOwnerToken")
            return
        }
        let backendUrl = getBackendUrl(call)
        let urlStr = "\(backendUrl)/api/kai/analyze"
        print("[\(TAG)] 🌐 URL: \(urlStr)")
        
        guard let url = URL(string: urlStr) else {
            call.reject("Invalid URL: \(urlStr)")
            return
        }
        
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
        
        var body: [String: Any] = [
            "user_id": userId,
            "ticker": ticker,
            "consent_token": consentToken,
            "risk_profile": riskProfile,
            "processing_mode": processingMode
        ]
        
        // Include context if provided
        if let context = call.getObject("context") {
            body["context"] = context
        }
        
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        
        urlSession.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            
            if let error = error {
                let errorMsg = "Network error: \(error.localizedDescription) | backendUrl: \(backendUrl)"
                print("[\(self.TAG)] ❌ \(errorMsg)")
                call.reject(errorMsg)
                return
            }
            
            if let httpResponse = response as? HTTPURLResponse {
                print("[\(self.TAG)] 📡 Response status: \(httpResponse.statusCode)")
                if !(200...299).contains(httpResponse.statusCode) {
                    let bodyStr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "no body"
                    let truncatedBody = bodyStr.count > 200 ? String(bodyStr.prefix(200)) + "..." : bodyStr
                    let errorMsg = "HTTP Error \(httpResponse.statusCode) | backendUrl: \(backendUrl) | body: \(truncatedBody)"
                    print("[\(self.TAG)] ❌ \(errorMsg)")
                    call.reject(errorMsg)
                    return
                }
            }
            
            guard let data = data else {
                print("[\(self.TAG)] ❌ No data received")
                call.reject("No data received")
                return
            }
            
            do {
                if let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    print("[\(self.TAG)] ✅ analyze success")
                    // Aligned with Android: return flat JSON directly
                    call.resolve(json)
                } else {
                    print("[\(self.TAG)] ❌ Invalid response format")
                    call.reject("Invalid response format")
                }
            } catch {
                print("[\(self.TAG)] ❌ JSON parsing error: \(error.localizedDescription)")
                call.reject("JSON parsing error: \(error.localizedDescription)")
            }
        }.resume()
    }
    
    // MARK: - Portfolio Import
    
    @objc func importPortfolio(_ call: CAPPluginCall) {
        print("[\(TAG)] 🔍 importPortfolio called")
        
        guard let userId = call.getString("userId"),
              let fileName = call.getString("fileName"),
              let mimeType = call.getString("mimeType"),
              let vaultOwnerToken = call.getString("vaultOwnerToken"),
              let fileBase64 = call.getString("fileBase64") else {
            print("[\(TAG)] ❌ Missing required parameters: userId, fileName, mimeType, vaultOwnerToken, fileBase64")
            call.reject("Missing required parameters: userId, fileName, mimeType, vaultOwnerToken, fileBase64")
            return
        }
        
        // Decode base64 file content
        guard let fileData = Data(base64Encoded: fileBase64) else {
            print("[\(TAG)] ❌ Invalid base64 file content")
            call.reject("Invalid base64 file content")
            return
        }
        
        // Check file size (max 25MB)
        if fileData.count > 25 * 1024 * 1024 {
            print("[\(TAG)] ❌ File too large")
            call.reject("File too large. Maximum size is 25MB.")
            return
        }
        
        let backendUrl = getBackendUrl(call)
        let urlStr = "\(backendUrl)/api/kai/portfolio/import"
        print("[\(TAG)] 🌐 URL: \(urlStr)")
        print("[\(TAG)] 📁 File: \(fileName) (\(fileData.count) bytes)")
        
        guard let url = URL(string: urlStr) else {
            call.reject("Invalid URL: \(urlStr)")
            return
        }
        
        // Create multipart form data request
        let boundary = "Boundary-\(UUID().uuidString)"
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        // Use VAULT_OWNER token for consent-gated access
        request.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
        
        // Build multipart body
        var body = Data()
        
        // Add user_id field
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append("Content-Disposition: form-data; name=\"user_id\"\r\n\r\n".data(using: .utf8)!)
        body.append("\(userId)\r\n".data(using: .utf8)!)
        
        // Add file field
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append("Content-Disposition: form-data; name=\"file\"; filename=\"\(fileName)\"\r\n".data(using: .utf8)!)
        body.append("Content-Type: \(mimeType)\r\n\r\n".data(using: .utf8)!)
        body.append(fileData)
        body.append("\r\n".data(using: .utf8)!)
        
        // Close boundary
        body.append("--\(boundary)--\r\n".data(using: .utf8)!)
        
        request.httpBody = body
        
        urlSession.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            
            if let error = error {
                let errorMsg = "Network error: \(error.localizedDescription) | backendUrl: \(backendUrl)"
                print("[\(self.TAG)] ❌ \(errorMsg)")
                call.reject(errorMsg)
                return
            }
            
            if let httpResponse = response as? HTTPURLResponse {
                print("[\(self.TAG)] 📡 Response status: \(httpResponse.statusCode)")
                if !(200...299).contains(httpResponse.statusCode) {
                    let bodyStr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "no body"
                    let truncatedBody = bodyStr.count > 500 ? String(bodyStr.prefix(500)) + "..." : bodyStr
                    let errorMsg = "HTTP Error \(httpResponse.statusCode) | backendUrl: \(backendUrl) | body: \(truncatedBody)"
                    print("[\(self.TAG)] ❌ \(errorMsg)")
                    call.reject(errorMsg)
                    return
                }
            }
            
            guard let data = data else {
                print("[\(self.TAG)] ❌ No data received")
                call.reject("No data received")
                return
            }
            
            do {
                if let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    print("[\(self.TAG)] ✅ importPortfolio success: holdings=\(json["holdings_count"] ?? "?")")
                    call.resolve(json)
                } else {
                    print("[\(self.TAG)] ❌ Invalid response format")
                    call.reject("Invalid response format")
                }
            } catch {
                print("[\(self.TAG)] ❌ JSON parsing error: \(error.localizedDescription)")
                call.reject("JSON parsing error: \(error.localizedDescription)")
            }
        }.resume()
    }

    // MARK: - Losers Analysis

    @objc func analyzePortfolioLosers(_ call: CAPPluginCall) {
        print("[\(TAG)] 🔍 analyzePortfolioLosers called")

        guard let userId = call.getString("userId"),
              let losers = call.getArray("losers", JSObject.self),
              let vaultOwnerToken = call.getString("vaultOwnerToken") else {
            print("[\(TAG)] ❌ Missing required parameters: userId, losers, vaultOwnerToken")
            call.reject("Missing required parameters: userId, losers, vaultOwnerToken")
            return
        }

        let thresholdPct = call.getDouble("thresholdPct") ?? -5.0
        let maxPositions = call.getInt("maxPositions") ?? 10

        let backendUrl = getBackendUrl(call)
        let urlStr = "\(backendUrl)/api/kai/portfolio/analyze-losers"
        print("[\(TAG)] 🌐 URL: \(urlStr)")

        guard let url = URL(string: urlStr) else {
            call.reject("Invalid URL: \(urlStr)")
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")

        let body: [String: Any] = [
            "user_id": userId,
            "losers": losers,
            "threshold_pct": thresholdPct,
            "max_positions": maxPositions
        ]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)

        urlSession.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }

            if let error = error {
                let errorMsg = "Network error: \(error.localizedDescription) | backendUrl: \(backendUrl)"
                print("[\(self.TAG)] ❌ \(errorMsg)")
                call.reject(errorMsg)
                return
            }

            if let httpResponse = response as? HTTPURLResponse {
                print("[\(self.TAG)] 📡 Response status: \(httpResponse.statusCode)")
                if !(200...299).contains(httpResponse.statusCode) {
                    let bodyStr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "no body"
                    let truncatedBody = bodyStr.count > 500 ? String(bodyStr.prefix(500)) + "..." : bodyStr
                    let errorMsg = "HTTP Error \(httpResponse.statusCode) | backendUrl: \(backendUrl) | body: \(truncatedBody)"
                    print("[\(self.TAG)] ❌ \(errorMsg)")
                    call.reject(errorMsg)
                    return
                }
            }

            guard let data = data else {
                print("[\(self.TAG)] ❌ No data received")
                call.reject("No data received")
                return
            }

            do {
                if let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    print("[\(self.TAG)] ✅ analyzePortfolioLosers success")
                    call.resolve(json)
                } else {
                    print("[\(self.TAG)] ❌ Invalid response format")
                    call.reject("Invalid response format")
                }
            } catch {
                print("[\(self.TAG)] ❌ JSON parsing error: \(error.localizedDescription)")
                call.reject("JSON parsing error: \(error.localizedDescription)")
            }
        }.resume()
    }
    
    // MARK: - Streaming (real-time SSE on iOS; avoids WKWebView fetch buffering)
    
    private static let kPortfolioStreamEvent = "portfolioStreamEvent"
    private static let kKaiStreamEvent = "kaiStreamEvent"
    
    private func makeStreamSession() -> URLSession {
        return sharedStreamSession
    }
    
    private func emitPortfolioEvents(_ events: [[String: Any]]) {
        guard !events.isEmpty else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            for data in events {
                self.notifyListeners(KaiPlugin.kPortfolioStreamEvent, data: data)
            }
        }
    }

    private func emitKaiEvents(_ events: [[String: Any]]) {
        guard !events.isEmpty else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            for data in events {
                self.notifyListeners(KaiPlugin.kKaiStreamEvent, data: data)
            }
        }
    }
    
    private func parseJSONObject(_ rawData: String) -> [String: Any]? {
        guard let data = rawData.data(using: .utf8) else { return nil }
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            return object
        }
        if let jsonValue = try? JSONSerialization.jsonObject(with: data) as? String,
           let nested = jsonValue.data(using: .utf8),
           let nestedObject = try? JSONSerialization.jsonObject(with: nested) as? [String: Any] {
            return nestedObject
        }
        return nil
    }

    private func parseSSEBlock(_ block: String) -> (eventName: String?, eventId: String?, payload: [String: Any]?) {
        var eventName: String?
        var eventId: String?
        var dataLines: [String] = []

        for raw in block.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(raw).trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("event:") {
                eventName = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("id:") {
                eventId = line.dropFirst(3).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("data:") {
                dataLines.append(line.dropFirst(5).trimmingCharacters(in: .whitespaces))
            }
        }

        let dataText = dataLines.joined(separator: "\n")
        guard !dataText.isEmpty else { return (eventName, eventId, nil) }
        return (eventName, eventId, parseJSONObject(dataText))
    }

    private func drainSSEBlocksLocked() -> [[String: Any]] {
        var batchedEvents: [[String: Any]] = []
        while let range = streamBuffer.range(of: "\n\n") {
            let block = String(streamBuffer[..<range.lowerBound])
            streamBuffer = String(streamBuffer[range.upperBound...])
            let parsed = parseSSEBlock(block)
            guard let payload = parsed.payload else { continue }
            let eventType = parsed.eventName ?? "message"
            batchedEvents.append([
                "event": eventType,
                "data": payload,
                "id": parsed.eventId ?? "",
            ])
        }
        return batchedEvents
    }
    
    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        streamStateLock.lock()
        // A detached stream may finish after a new attachment starts. Never let
        // a stale dataTask emit into, or settle, the newer attachment.
        guard let activeTask = streamTask, dataTask === activeTask else {
            streamStateLock.unlock()
            return
        }
        let decoded = KaiPlugin.decodeStreamingUtf8Chunk(data, carry: &streamUtf8Carry, flush: false)
        guard !decoded.isEmpty else {
            streamStateLock.unlock()
            return
        }
        let normalized = decoded.replacingOccurrences(of: "\r\n", with: "\n")
        if let statusCode = (dataTask.response as? HTTPURLResponse)?.statusCode,
           !(200...299).contains(statusCode) {
            if !streamErrorBodyExceededLimit {
                let candidate = streamBuffer + normalized
                if candidate.lengthOfBytes(using: .utf8) <= KaiStreamLifecycleErrorClassifier.maxStreamErrorBodyBytes {
                    streamBuffer = candidate
                } else {
                    streamBuffer = ""
                    streamErrorBodyExceededLimit = true
                }
            }
            streamStateLock.unlock()
            return
        }
        streamBuffer += normalized
        let isKai = (activeStreamKind == "kai")
        let events = drainSSEBlocksLocked()
        streamStateLock.unlock()

        if isKai {
            emitKaiEvents(events)
        } else {
            emitPortfolioEvents(events)
        }
    }
    
    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        streamStateLock.lock()
        guard let activeTask = streamTask, task === activeTask else {
            streamStateLock.unlock()
            return
        }
        let call = streamCall
        let isKai = (activeStreamKind == "kai")
        if !streamUtf8Carry.isEmpty {
            let tail = KaiPlugin.decodeStreamingUtf8Chunk(Data(), carry: &streamUtf8Carry, flush: true)
            streamBuffer += tail.replacingOccurrences(of: "\r\n", with: "\n")
        }
        let responseStatus = (task.response as? HTTPURLResponse)?.statusCode
        let responseBody = streamBuffer
        var finalEvents: [[String: Any]] = []

        if error == nil, let statusCode = responseStatus, (200...299).contains(statusCode) {
            if !streamBuffer.isEmpty {
                streamBuffer += "\n\n"
                finalEvents = drainSSEBlocksLocked()
            }
        }
        streamCall = nil
        streamTask = nil
        streamBuffer = ""
        streamUtf8Carry.removeAll(keepingCapacity: false)
        streamErrorBodyExceededLimit = false
        streamStateLock.unlock()

        if !finalEvents.isEmpty {
            if isKai {
                emitKaiEvents(finalEvents)
            } else {
                emitPortfolioEvents(finalEvents)
            }
        }
        
        DispatchQueue.main.async { [weak self] in
            guard self != nil else { return }
            if let error = error {
                call?.reject("Stream error: \(error.localizedDescription)")
                return
            }
            if let statusCode = responseStatus, !(200...299).contains(statusCode) {
                let code = KaiStreamLifecycleErrorClassifier.bridgeCode(
                    statusCode: statusCode,
                    body: responseBody
                )
                call?.reject("Stream request was rejected.", code)
                return
            }
            call?.resolve(["success": true])
        }
    }

    private func startLockedStream(call: CAPPluginCall, kind: String, request: URLRequest) -> Bool {
        let session = makeStreamSession()
        streamStateLock.lock()
        if streamCall != nil {
            streamStateLock.unlock()
            call.reject("A stream is already in progress")
            return false
        }
        activeStreamKind = kind
        streamCall = call
        streamBuffer = ""
        streamUtf8Carry.removeAll(keepingCapacity: true)
        streamErrorBodyExceededLimit = false
        let task = session.dataTask(with: request)
        streamTask = task
        streamStateLock.unlock()
        task.resume()
        return true
    }
    
    @objc func streamPortfolioImport(_ call: CAPPluginCall) {
        guard let userId = call.getString("userId"),
              let fileName = call.getString("fileName"),
              let mimeType = call.getString("mimeType"),
              let vaultOwnerToken = call.getString("vaultOwnerToken"),
              let fileBase64 = call.getString("fileBase64") else {
            call.reject("Missing required parameters: userId, fileName, mimeType, vaultOwnerToken, fileBase64")
            return
        }
        guard let fileData = Data(base64Encoded: fileBase64) else {
            call.reject("Invalid base64 file content")
            return
        }
        if fileData.count > 25 * 1024 * 1024 {
            call.reject("File too large. Maximum size is 25MB.")
            return
        }
        streamStateLock.lock()
        let busy = (streamCall != nil)
        streamStateLock.unlock()
        if busy {
            call.reject("A stream is already in progress")
            return
        }
        
        let backendUrl = getBackendUrl(call)
        let urlStr = "\(backendUrl)/api/kai/portfolio/import/stream"
        guard let url = URL(string: urlStr) else {
            call.reject("Invalid URL: \(urlStr)")
            return
        }
        
        let boundary = "Boundary-\(UUID().uuidString)"
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
        
        var body = Data()
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append("Content-Disposition: form-data; name=\"user_id\"\r\n\r\n".data(using: .utf8)!)
        body.append("\(userId)\r\n".data(using: .utf8)!)
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append("Content-Disposition: form-data; name=\"file\"; filename=\"\(fileName)\"\r\n".data(using: .utf8)!)
        body.append("Content-Type: \(mimeType)\r\n\r\n".data(using: .utf8)!)
        body.append(fileData)
        body.append("\r\n--\(boundary)--\r\n".data(using: .utf8)!)
        request.httpBody = body
        
        _ = startLockedStream(call: call, kind: "portfolio", request: request)
    }

    @objc func streamPortfolioImportRun(_ call: CAPPluginCall) {
        guard let runId = call.getString("runId"),
              let userId = call.getString("userId"),
              let vaultOwnerToken = call.getString("vaultOwnerToken") else {
            call.reject("Missing required parameters: runId, userId, vaultOwnerToken")
            return
        }
        let cursor = max(0, call.getInt("cursor") ?? 0)

        let backendUrl = getBackendUrl(call)
        let encodedRunId = runId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? runId
        guard var components = URLComponents(string: "\(backendUrl)/api/kai/portfolio/import/run/\(encodedRunId)/stream") else {
            call.reject("Invalid URL components for streamPortfolioImportRun")
            return
        }
        components.queryItems = [
            URLQueryItem(name: "user_id", value: userId),
            URLQueryItem(name: "cursor", value: String(cursor)),
        ]
        guard let url = components.url else {
            call.reject("Invalid URL for streamPortfolioImportRun")
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")

        _ = startLockedStream(call: call, kind: "portfolio", request: request)
    }

    @objc func streamKaiAnalysis(_ call: CAPPluginCall) {
        guard let vaultOwnerToken = call.getString("vaultOwnerToken") else {
            call.reject("Missing vaultOwnerToken")
            return
        }
        guard let body = call.getObject("body") else {
            call.reject("Missing body")
            return
        }
        streamStateLock.lock()
        let busy = (streamCall != nil)
        streamStateLock.unlock()
        if busy {
            call.reject("A stream is already in progress")
            return
        }

        let backendUrl = getBackendUrl(call)
        let runId = (body["run_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let request: URLRequest

        if !runId.isEmpty {
            guard let userId = (body["user_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !userId.isEmpty else {
                call.reject("Missing user_id for run stream")
                return
            }
            let cursor =
                (body["resume_cursor"] as? Int) ??
                (body["resume_cursor"] as? NSNumber)?.intValue ??
                0
            let encodedRunId = runId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? runId
            guard var components = URLComponents(string: "\(backendUrl)/api/kai/analyze/run/\(encodedRunId)/stream") else {
                call.reject("Invalid URL components for streamKaiAnalysis run")
                return
            }
            components.queryItems = [
                URLQueryItem(name: "user_id", value: userId),
                URLQueryItem(name: "cursor", value: String(max(0, cursor))),
            ]
            guard let url = components.url else {
                call.reject("Invalid URL for streamKaiAnalysis run")
                return
            }
            var runRequest = URLRequest(url: url)
            runRequest.httpMethod = "GET"
            runRequest.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
            runRequest.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            request = runRequest
        } else {
            let urlStr = "\(backendUrl)/api/kai/analyze/stream"
            guard let url = URL(string: urlStr) else {
                call.reject("Invalid URL: \(urlStr)")
                return
            }

            var analysisRequest = URLRequest(url: url)
            analysisRequest.httpMethod = "POST"
            analysisRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
            analysisRequest.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
            analysisRequest.httpBody = try? JSONSerialization.data(withJSONObject: body)
            request = analysisRequest
        }

        _ = startLockedStream(call: call, kind: "kai", request: request)
    }

    @objc func cancelKaiAnalysisStream(_ call: CAPPluginCall) {
        // This is intentionally attachment-only. The debate run remains owned
        // by the backend and may only be canceled through its explicit API.
        streamStateLock.lock()
        guard activeStreamKind == "kai", let activeTask = streamTask else {
            streamStateLock.unlock()
            call.resolve(["cancelled": false])
            return
        }

        let activeCall = streamCall
        streamCall = nil
        streamTask = nil
        streamBuffer = ""
        streamUtf8Carry.removeAll(keepingCapacity: false)
        streamErrorBodyExceededLimit = false
        streamStateLock.unlock()
        activeTask.cancel()

        // Settle the original Capacitor promise so its JavaScript wrapper can
        // release its listener. The aborting ReadableStream is already closed.
        activeCall?.reject("KAI_STREAM_ATTACHMENT_CANCELLED")
        call.resolve(["cancelled": true])
    }
    
    @objc func streamPortfolioAnalyzeLosers(_ call: CAPPluginCall) {
        guard let bodyJson = call.getObject("body"),
              let vaultOwnerToken = call.getString("vaultOwnerToken") else {
            call.reject("Missing required parameters: body, vaultOwnerToken")
            return
        }
        
        let backendUrl = getBackendUrl(call)
        let urlStr = "\(backendUrl)/api/kai/portfolio/analyze-losers/stream"
        guard let url = URL(string: urlStr) else {
            call.reject("Invalid URL: \(urlStr)")
            return
        }
        
        guard let bodyData = try? JSONSerialization.data(withJSONObject: bodyJson) else {
            call.reject("Invalid body JSON")
            return
        }
        
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
        request.httpBody = bodyData
        
        _ = startLockedStream(call: call, kind: "portfolio", request: request)
    }
    
    // MARK: - Chat Methods
    
    @objc func chat(_ call: CAPPluginCall) {
        print("[\(TAG)] 🔍 chat called")
        
        guard let userId = call.getString("userId"),
              let message = call.getString("message"),
              let vaultOwnerToken = call.getString("vaultOwnerToken") else {
            print("[\(TAG)] ❌ Missing required parameters: userId, message, vaultOwnerToken")
            call.reject("Missing required parameters: userId, message, vaultOwnerToken")
            return
        }
        
        let conversationId = call.getString("conversationId")
        let backendUrl = getBackendUrl(call)
        let urlStr = "\(backendUrl)/api/kai/chat"
        print("[\(TAG)] 🌐 URL: \(urlStr)")
        
        guard let url = URL(string: urlStr) else {
            call.reject("Invalid URL: \(urlStr)")
            return
        }
        
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // Use VAULT_OWNER token for consent-gated access
        request.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
        
        var body: [String: Any] = [
            "user_id": userId,
            "message": message
        ]
        
        if let convId = conversationId {
            body["conversation_id"] = convId
        }
        
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        
        urlSession.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            
            if let error = error {
                let errorMsg = "Network error: \(error.localizedDescription) | backendUrl: \(backendUrl)"
                print("[\(self.TAG)] ❌ \(errorMsg)")
                call.reject(errorMsg)
                return
            }
            
            if let httpResponse = response as? HTTPURLResponse {
                print("[\(self.TAG)] 📡 Response status: \(httpResponse.statusCode)")
                if !(200...299).contains(httpResponse.statusCode) {
                    let bodyStr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "no body"
                    let truncatedBody = bodyStr.count > 200 ? String(bodyStr.prefix(200)) + "..." : bodyStr
                    let errorMsg = "HTTP Error \(httpResponse.statusCode) | backendUrl: \(backendUrl) | body: \(truncatedBody)"
                    print("[\(self.TAG)] ❌ \(errorMsg)")
                    call.reject(errorMsg)
                    return
                }
            }
            
            guard let data = data else {
                print("[\(self.TAG)] ❌ No data received")
                call.reject("No data received")
                return
            }
            
            do {
                if let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    print("[\(self.TAG)] ✅ chat success")
                    call.resolve(json)
                } else {
                    print("[\(self.TAG)] ❌ Invalid response format")
                    call.reject("Invalid response format")
                }
            } catch {
                print("[\(self.TAG)] ❌ JSON parsing error: \(error.localizedDescription)")
                call.reject("JSON parsing error: \(error.localizedDescription)")
            }
        }.resume()
    }
    
    @objc func getInitialChatState(_ call: CAPPluginCall) {
        print("[\(TAG)] 🔍 getInitialChatState called")
        
        guard let userId = call.getString("userId") else {
            print("[\(TAG)] ❌ Missing required parameter: userId")
            call.reject("Missing required parameter: userId")
            return
        }
        
        // Consent-gated: requires VAULT_OWNER token
        guard let vaultOwnerToken = call.getString("vaultOwnerToken"), !vaultOwnerToken.isEmpty else {
            call.reject("Missing required parameter: vaultOwnerToken")
            return
        }
        let backendUrl = getBackendUrl(call)
        let urlStr = "\(backendUrl)/api/kai/chat/initial-state/\(userId)"
        print("[\(TAG)] 🌐 URL: \(urlStr)")
        
        guard let url = URL(string: urlStr) else {
            call.reject("Invalid URL: \(urlStr)")
            return
        }
        
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(vaultOwnerToken)", forHTTPHeaderField: "Authorization")
        
        urlSession.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            
            if let error = error {
                let errorMsg = "Network error: \(error.localizedDescription) | backendUrl: \(backendUrl)"
                print("[\(self.TAG)] ❌ \(errorMsg)")
                call.reject(errorMsg)
                return
            }
            
            if let httpResponse = response as? HTTPURLResponse {
                print("[\(self.TAG)] 📡 Response status: \(httpResponse.statusCode)")
                if !(200...299).contains(httpResponse.statusCode) {
                    let bodyStr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "no body"
                    let truncatedBody = bodyStr.count > 200 ? String(bodyStr.prefix(200)) + "..." : bodyStr
                    let errorMsg = "HTTP Error \(httpResponse.statusCode) | backendUrl: \(backendUrl) | body: \(truncatedBody)"
                    print("[\(self.TAG)] ❌ \(errorMsg)")
                    call.reject(errorMsg)
                    return
                }
            }
            
            guard let data = data else {
                print("[\(self.TAG)] ❌ No data received")
                call.reject("No data received")
                return
            }
            
            do {
                if let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    print("[\(self.TAG)] ✅ getInitialChatState success")
                    call.resolve(json)
                } else {
                    print("[\(self.TAG)] ❌ Invalid response format")
                    call.reject("Invalid response format")
                }
            } catch {
                print("[\(self.TAG)] ❌ JSON parsing error: \(error.localizedDescription)")
                call.reject("JSON parsing error: \(error.localizedDescription)")
            }
        }.resume()
    }
}
