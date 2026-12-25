/**
 * Hussh Consent Protocol - Capacitor Native Plugins
 *
 * This file registers the native Swift plugins that implement the consent protocol.
 * The plugins provide:
 *
 * - HushhConsentPlugin: Token issuance, validation, revocation (mirrors token.py)
 * - HushhVaultPlugin: Encrypted storage with SQLCipher (mirrors encrypt.ts + vault)
 * - HushhKeychainPlugin: iOS Keychain for secure key storage
 *
 * IMPORTANT: These plugins call into native Swift code.
 * For web/cloud deployment, use the existing API routes instead.
 */

import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { NativeDeletionPhoneProofPlugin, NativeGoogleContactsAuthorization } from "./types/auth";
export type { NativeGoogleContactsAuthorization } from "./types/auth";

import type {
  // Consent types
  IssueTokenOptions,
  IssueTokenResult,
  ValidateTokenOptions,
  ValidateTokenResult,
  RevokeTokenOptions,
  CreateTrustLinkOptions,
  TrustLink,
  VerifyTrustLinkOptions,
  VerifyTrustLinkResult,
  // Vault types
  EncryptDataOptions,
  EncryptedPayload,
  DecryptDataOptions,
  DecryptDataResult,
  StorePreferenceOptions,
  GetPreferencesOptions,
  GetPreferencesResult,
  DeriveKeyOptions,
  DeriveKeyResult,
  // Keychain types
  KeychainSetOptions,
  KeychainGetOptions,
  KeychainGetResult,
  KeychainDeleteOptions,
} from "./types";

// ==================== HushhAuthPlugin ====================
// Native iOS/Android Authentication (Google Sign-In + Sign in with Apple)

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  photoUrl: string;
  emailVerified?: boolean;
  phoneNumber?: string | null;
}

export interface HushhAuthGetIdTokenOptions {
  /**
   * Require Firebase to validate and mint the token again. A forced refresh
   * must never fall back to a token cached in memory or secure storage.
   */
  forceRefresh?: boolean;
}

/**
 * Stable rejection codes emitted by HushhAuth token validation on every
 * platform. Human-readable SDK error details stay in native logs; callers
 * make session decisions from these machine-readable values only.
 */
export const HUSHH_AUTH_TOKEN_ERROR_CODE = {
  userNotFound: "auth/user-not-found",
  userDisabled: "auth/user-disabled",
  invalidUserToken: "auth/invalid-user-token",
  userTokenExpired: "auth/user-token-expired",
  networkRequestFailed: "auth/network-request-failed",
  internalError: "auth/internal-error",
} as const;

export type HushhAuthTokenErrorCode =
  (typeof HUSHH_AUTH_TOKEN_ERROR_CODE)[keyof typeof HUSHH_AUTH_TOKEN_ERROR_CODE];

export interface HushhAuthPlugin extends NativeDeletionPhoneProofPlugin {
  /** One invocation, bound to the selected signup account; no Firebase exchange. */
  authorizeGoogleContacts(options: {
    expectedUserId: string;
    requestMissingScope?: boolean;
  }): Promise<NativeGoogleContactsAuthorization>;
  /** Fresh Google proof for the current Firebase user; never replaces sign-in. */
  reauthenticateGoogleIdentity(options: {
    expectedUserId: string;
  }): Promise<{ userId: string; idToken: string }>;
  /** Fresh Apple proof for the current Firebase user; never replaces sign-in. */
  reauthenticateAppleIdentity(options: { expectedUserId: string }): Promise<{ userId: string; idToken: string }>;

  /**
   * Sign in with Google using native iOS/Android UI
   * Returns ID token + access token for Firebase credential exchange
   */
  signIn(): Promise<{
    idToken: string;
    accessToken: string;
    user: AuthUser;
    isNewUser?: boolean;
  }>;

  /**
   * Requests Gmail consent through the platform Google Sign-In SDK.
   *
   * The result is a single-use server authorization code. It is handed to the
   * authenticated backend immediately and is never persisted by the app.
   */
  connectGmail(options: {
    serverClientId: string;
    purpose: "read" | "send" | "compose";
    preserveSend?: boolean;
    preserveModify?: boolean;
    loginHint?: string;
    forceSelectAccount?: boolean;
  }): Promise<{
    serverAuthCode: string;
  }>;

  /**
   * Requests Calendar consent through the platform Google Sign-In SDK.
   * The server authorization code is exchanged only by the authenticated API.
   */
  connectCalendar(options: {
    serverClientId: string;
    accessLevel: "read" | "manage";
    includeCalendarList?: boolean;
    includeGuestPhotos?: boolean;
    includeMeetingFiles?: boolean;
    includeMailAccess?: boolean;
    /** The Mail scopes to ask for: omit for the whole pair. Only read and send exist. */
    mailScopes?: Array<"read" | "send">;
    loginHint?: string;
    forceSelectAccount?: boolean;
  }): Promise<{
    serverAuthCode: string;
  }>;

  /** Read-only Drive consent; never changes the app's Firebase identity. */
  connectDrive(options: {
    serverClientId: string;
  }): Promise<{ serverAuthCode: string }>;

  /**
   * Opens the server-authored Drive authorization URL in a native browser
   * surface. The backend receives the provider callback and the bridge returns
   * only the opaque attempt reference and terminal outcome.
   */
  connectDrive(options: {
    authorizeUrl: string;
    attemptId: string;
    expiresAt: number;
    expectedUserId: string;
  }): Promise<{
    attemptId: string;
    outcome: "ready" | "cancelled" | "failed";
  }>;

  /**
   * Opens the server-authored Google selected-file Picker in the native
   * browser surface. The bridge returns no file identifiers, OAuth material,
   * or provider metadata; the owner-protected backend stages candidates until
   * the person explicitly confirms them in One.
   */
  pickDriveFiles(options: {
    authorizeUrl: string;
    attemptId: string;
    expiresAt: number;
    expectedUserId: string;
  }): Promise<{
    attemptId: string;
    outcome: "ready" | "cancelled" | "failed";
  }>;

  /**
   * Sign in with Apple using native iOS AuthenticationServices or Firebase OAuthProvider
   *
   * iOS: Uses ASAuthorizationController (native Apple Sign-In sheet)
   * Android/Web: Uses Firebase OAuthProvider (web-based OAuth flow)
   *
   * Returns ID token for Firebase credential exchange
   * Note: Apple may return hidden email (relay address) if user chose to hide it
   */
  signInWithApple(): Promise<{
    isNewUser?: boolean;
    idToken: string;
    accessToken?: string;
    rawNonce?: string; // iOS only - needed for JS SDK sync if required
    user: AuthUser;
  }>;

  /**
   * Sign out from all providers (clears tokens from Keychain/Keystore)
   */
  signOut(): Promise<void>;

  /**
   * Get the current ID token. Normal reads may use memory or secure storage;
   * forced reads require an authoritative Firebase refresh.
   */
  getIdToken(
    options?: HushhAuthGetIdTokenOptions,
  ): Promise<{ idToken: string | null }>;

  /**
   * Get currently signed-in user
   */
  getCurrentUser(): Promise<{ user: AuthUser | null }>;

  /**
   * Check if user is signed in
   */
  isSignedIn(): Promise<{ signedIn: boolean }>;
}

export const HushhAuth = registerPlugin<HushhAuthPlugin>("HushhAuth", {
  web: () => import("./plugins/auth-web").then((m) => new m.HushhAuthWeb()),
});

// ==================== HushhConsentPlugin ====================
// Mirrors: consent-protocol/hushh_mcp/consent/token.py
//          consent-protocol/hushh_mcp/trust/link.py

export interface HushhConsentPlugin {
  /**
   * Issue a new consent token
   * Mirrors: issue_token() in token.py
   *
   * Token format: HCT:base64(userId|agentId|scope|issuedAt|expiresAt).signature
   */
  issueToken(options: IssueTokenOptions): Promise<IssueTokenResult>;

  /**
   * Validate a consent token
   * Mirrors: validate_token() in token.py
   *
   * Checks: prefix, signature (HMAC-SHA256), expiry, scope match
   */
  validateToken(options: ValidateTokenOptions): Promise<ValidateTokenResult>;

  /**
   * Revoke a consent token
   * Mirrors: revoke_token() in token.py
   */
  revokeToken(options: RevokeTokenOptions): Promise<void>;

  /**
   * Check if a token is revoked
   * Mirrors: is_token_revoked() in token.py
   */
  isTokenRevoked(options: { token: string }): Promise<{ revoked: boolean }>;

  /**
   * Create a TrustLink for agent-to-agent delegation
   * Mirrors: create_trust_link() in link.py
   */
  createTrustLink(options: CreateTrustLinkOptions): Promise<TrustLink>;

  /**
   * Verify a TrustLink
   * Mirrors: verify_trust_link() in link.py
   */
  verifyTrustLink(
    options: VerifyTrustLinkOptions,
  ): Promise<VerifyTrustLinkResult>;

  // ==================== Backend API Methods ====================

  /**
   * Issue VAULT_OWNER consent token for authenticated user.
   *
   * Called after vault unlock. Verifies Firebase ID token and issues
   * the master VAULT_OWNER scope token for accessing own vault data.
   *
   * Platform routing:
   * - iOS/Android: Native HTTP call to /api/consent/vault-owner-token
   * - Web: Proxies through Next.js API route (not typically called directly)
   */
  issueVaultOwnerToken(options: {
    userId: string;
    renewalOfToken?: string; // Prior owner grant; renewal must not bypass revocation.
    authToken?: string; // Firebase ID token (legacy name)
    idToken?: string; // Firebase ID token (preferred)
  }): Promise<{
    token: string;
    expiresAt: number;
    scope: string;
    renewalValidated?: boolean;
  }>;

  /**
   * Publish the current unlocked VAULT_OWNER session to the shared iMessage
   * Keychain group. Native only; no-op fallback on web.
   */
  publishIMessageSession(options: {
    userId: string;
    sessionGeneration: number;
    vaultOwnerToken?: string;
    accessToken?: string; // Legacy alias for vaultOwnerToken.
    vaultKey?: string;
    expiresAt: number;
    firebaseIDToken?: string;
    idToken?: string; // Legacy alias for firebaseIDToken.
    displayName?: string | null;
    email?: string | null;
    avatarURL?: string | null;
    photoUrl?: string | null; // Legacy alias for avatarURL.
  }): Promise<{ published: boolean }>;

  /** Clear the shared iMessage session when the vault locks or user signs out. */
  clearIMessageSession(): Promise<{
    cleared: boolean;
    sessionGeneration: number;
  }>;

  getPending(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<{ consents: any[] }>;

  getActive(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<{ consents: any[] }>;

  getHistory(options: {
    userId: string;
    vaultOwnerToken?: string;
    page?: number;
    limit?: number;
  }): Promise<{ items: any[] }>;

  approve(options: {
    requestId: string;
    userId?: string;
    encryptedData?: string;
    encryptedIv?: string;
    encryptedTag?: string;
    wrappedExportKey?: string;
    wrappedKeyIv?: string;
    wrappedKeyTag?: string;
    senderPublicKey?: string;
    wrappingAlg?: string;
    connectorKeyId?: string;
    sourceContentRevision?: number;
    sourceManifestRevision?: number;
    durationHours?: number;
    modelProcessingAllowed?: boolean;
    exportEnvelope?: import("@/lib/consent/export-envelope-v2").ConsentExportEnvelopeSubmissionV2;
    vaultOwnerToken?: string;
  }): Promise<{ success: boolean }>;

  deny(options: {
    requestId: string;
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<{ success: boolean }>;

  cancel(options: {
    requestId: string;
    vaultOwnerToken?: string;
  }): Promise<{ success: boolean }>;

  revokeConsent(options: {
    userId: string;
    scope: string;
    requestId?: string;
    vaultOwnerToken?: string;
  }): Promise<{ success: boolean; lockVault?: boolean }>;
}

export const HushhConsent = registerPlugin<HushhConsentPlugin>("HushhConsent", {
  // Web fallback - in web/cloud mode, these would call the API routes
  web: () =>
    import("./plugins/consent-web").then((m) => new m.HushhConsentWeb()),
});

// ==================== HushhVaultPlugin ====================
// Mirrors: lib/vault/encrypt.ts (client-side encryption)
//          consent-protocol vault storage concepts

export interface HushhVaultPlugin {
  /**
   * Derive an encryption key from passphrase
   * Mirrors: PBKDF2 key derivation in encrypt.ts
   *
   * Uses: PBKDF2 with 100,000 iterations, SHA-256, 256-bit output
   */
  deriveKey(options: DeriveKeyOptions): Promise<DeriveKeyResult>;

  /**
   * Encrypt data using AES-256-GCM
   * Mirrors: encryptData() in encrypt.ts
   *
   * Uses: 12-byte IV, returns ciphertext + IV + tag in base64
   */
  encryptData(options: EncryptDataOptions): Promise<EncryptedPayload>;

  /**
   * Decrypt data using AES-256-GCM
   * Mirrors: decryptData() in encrypt.ts
   */
  decryptData(options: DecryptDataOptions): Promise<DecryptDataResult>;

  /**
   * Legacy local preference write surface.
   * Route-facing features should use cloud-backed preference flows instead.
   * @deprecated Use cloud-backed storePreferencesToCloud instead. Retained for native plugin bridge compat.
   */
  storePreference(options: StorePreferenceOptions): Promise<void>;

  /**
   * Legacy local preference read surface kept for compatibility.
   * @deprecated Use cloud-backed preference endpoints instead. Retained for native plugin bridge compat.
   */
  getPreferences(options: GetPreferencesOptions): Promise<GetPreferencesResult>;

  /**
   * Legacy local preference delete surface kept for compatibility.
   * @deprecated Use cloud-backed preference endpoints instead. Retained for native plugin bridge compat.
   */
  deletePreferences(options: { userId: string; domain: string }): Promise<void>;

  // ==================== Cloud DB Methods ====================
  // These call the Cloud Run backend directly from iOS

  /**
   * Check if user has a vault on Cloud DB
   * Replaces: /api/vault/check endpoint on iOS
   */
  hasVault(options: {
    userId: string;
    authToken?: string;
  }): Promise<{ exists: boolean }>;

  /**
   * Get encrypted vault key from Cloud DB
   * Replaces: /api/vault/get endpoint on iOS
   */
  getVault(options: { userId: string; authToken?: string }): Promise<{
    vaultKeyHash: string;
    primaryMethod: string;
    primaryWrapperId?: string;
    recoveryEncryptedVaultKey: string;
    recoverySalt: string;
    recoveryIv: string;
    wrappers: Array<{
      method: string;
      wrapperId?: string;
      encryptedVaultKey: string;
      salt: string;
      iv: string;
      passkeyCredentialId?: string;
      passkeyPrfSalt?: string;
      passkeyRpId?: string;
      passkeyProvider?: string;
      passkeyDeviceLabel?: string;
      passkeyLastUsedAt?: number;
    }>;
  }>;

  /**
   * Store encrypted vault key to Cloud DB
   * Replaces: /api/vault/setup endpoint on iOS
   */
  setupVault(options: {
    userId: string;
    vaultKeyHash: string;
    primaryMethod: string;
    primaryWrapperId?: string;
    recoveryEncryptedVaultKey: string;
    recoverySalt: string;
    recoveryIv: string;
    wrappers: Array<{
      method: string;
      wrapperId?: string;
      encryptedVaultKey: string;
      salt: string;
      iv: string;
      passkeyCredentialId?: string;
      passkeyPrfSalt?: string;
      passkeyRpId?: string;
      passkeyProvider?: string;
      passkeyDeviceLabel?: string;
      passkeyLastUsedAt?: number;
    }>;
    authToken?: string;
  }): Promise<{ success: boolean }>;

  upsertVaultWrapper(options: {
    userId: string;
    vaultKeyHash: string;
    method: string;
    wrapperId?: string;
    encryptedVaultKey: string;
    salt: string;
    iv: string;
    passkeyCredentialId?: string;
    passkeyPrfSalt?: string;
    passkeyRpId?: string;
    passkeyProvider?: string;
    passkeyDeviceLabel?: string;
    passkeyLastUsedAt?: number;
    authToken?: string;
    vaultOwnerToken: string;
  }): Promise<{ success: boolean }>;

  deleteVaultWrapper(options: {
    userId: string;
    vaultKeyHash: string;
    method: string;
    wrapperId?: string;
    fallbackPrimaryMethod?: string;
    fallbackPrimaryWrapperId?: string;
    authToken?: string;
    vaultOwnerToken?: string;
  }): Promise<{ success: boolean }>;

  setPrimaryVaultMethod(options: {
    userId: string;
    primaryMethod: string;
    primaryWrapperId?: string;
    authToken?: string;
    vaultOwnerToken: string;
  }): Promise<{ success: boolean }>;

  isPasskeyAvailable(options?: { rpId?: string }): Promise<{
    available: boolean;
    reason?: string;
  }>;

  registerPasskeyPrf(options: {
    userId: string;
    displayName: string;
    rpId: string;
    /** Opaque UI attempt token used only to scope cancellation. */
    requestId?: string;
  }): Promise<{
    credentialId: string;
    prfSalt: string;
    vaultKeyHex: string;
  }>;

  authenticatePasskeyPrf(options: {
    userId: string;
    rpId: string;
    credentialId?: string;
    prfSalt: string;
    /** Opaque UI attempt token used only to scope cancellation. */
    requestId?: string;
  }): Promise<{
    credentialId: string;
    vaultKeyHex: string;
  }>;

  /**
   * Dismiss the active native passkey ceremony, if this request owns it.
   * Native implementations keep their in-flight lease until the original
   * system callback settles so a replacement sheet cannot race dismissal.
   */
  cancelPasskeyAuthentication(options?: {
    requestId?: string;
  }): Promise<{ cancelled: boolean }>;

  // Consents (New)
  /**
   * Canonical cross-platform encrypted preference write path.
   * Native method mapping to /db/$domain/store
   */
  storePreferencesToCloud(options: {
    userId: string;
    domain: string;
    fieldName: string;
    ciphertext: string;
    iv: string;
    tag: string;
    consentToken: string;
    authToken?: string;
  }): Promise<{ success: boolean }>;

  getPendingConsents(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<{ pending: any[] }>;

  getActiveConsents(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<{ active: any[] }>;

  getConsentHistory(options: {
    userId: string;
    vaultOwnerToken?: string;
    page?: number;
    limit?: number;
  }): Promise<{ items: any[] }>;

  /**
   * Vault status (domain counts without decrypted data).
   * Calls backend: POST /db/vault/status
   * Requires:
   * - Firebase ID token as `authToken` (Authorization header)
   * - VAULT_OWNER token as `vaultOwnerToken` (JSON body `consentToken`)
   */
  getVaultStatus(options: {
    userId: string;
    vaultOwnerToken: string;
    authToken: string;
  }): Promise<Record<string, unknown>>;

  /**
   * Legacy domain-specific preference read kept for native bridge compatibility.
   * @deprecated Use token-enforced vault/domain flows instead.
   */
  getFoodPreferences(options: {
    userId: string;
    vaultOwnerToken: string;
    authToken?: string;
  }): Promise<{ domain: "food"; preferences: unknown | null }>;

  /**
   * Legacy domain-specific profile read kept for native bridge compatibility.
   * @deprecated Use token-enforced vault/domain flows instead.
   */
  getProfessionalData(options: {
    userId: string;
    vaultOwnerToken: string;
    authToken?: string;
  }): Promise<{ domain: "professional"; preferences: unknown | null }>;
}

export const HushhVault = registerPlugin<HushhVaultPlugin>("HushhVault", {
  web: () => import("./plugins/vault-web").then((m) => new m.HushhVaultWeb()),
});

// ==================== HushhKeychainPlugin ====================
// iOS Keychain for secure storage of vault key and secrets

export interface HushhKeychainPlugin {
  /**
   * Store a value in iOS Keychain
   */
  set(options: KeychainSetOptions): Promise<void>;

  /**
   * Retrieve a value from iOS Keychain
   */
  get(options: KeychainGetOptions): Promise<KeychainGetResult>;

  /**
   * Delete a value from iOS Keychain
   */
  delete(options: KeychainDeleteOptions): Promise<void>;

  /**
   * Check if biometric authentication is available
   */
  isBiometricAvailable(): Promise<{
    available: boolean;
    type: "faceId" | "touchId" | "none";
  }>;

  /**
   * Store a value requiring biometric authentication to retrieve
   */
  setBiometric(
    options: KeychainSetOptions & { promptMessage: string },
  ): Promise<void>;

  /** Delete the separate biometric-protected value for this key. */
  deleteBiometric(options: KeychainDeleteOptions): Promise<void>;

  /**
   * Retrieve a biometric-protected value
   */
  getBiometric(
    options: KeychainGetOptions & { promptMessage: string; requestId?: string },
  ): Promise<KeychainGetResult>;

  /**
   * Dismiss the active biometric prompt. A requestId only cancels the matching
   * UI attempt; no active request is a successful no-op.
   */
  cancelBiometricAuthentication(options?: {
    requestId?: string;
  }): Promise<{ cancelled: boolean }>;
}

export const HushhKeychain = registerPlugin<HushhKeychainPlugin>(
  "HushhKeychain",
  {
    web: () =>
      import("./plugins/keychain-web").then((m) => new m.HushhKeychainWeb()),
  },
);

// Compatibility exports share the same registration as native haptics.
export { HushhSettingsNative } from "./settings";
export type { HushhSettingsData, HushhSettingsPlugin } from "./settings";

// ==================== HushhDatabasePlugin ====================
// Local SQLite/IndexedDB storage

export interface HushhDatabasePlugin {
  initialize(): Promise<{ success: boolean }>;
  hasVault(options: { userId: string }): Promise<{ exists: boolean }>;
  storeVaultKey(options: {
    userId: string;
    authMethod: string;
    encryptedVaultKey: string;
    salt: string;
    iv: string;
    recoveryEncryptedVaultKey: string;
    recoverySalt: string;
    recoveryIv: string;
  }): Promise<{ success: boolean }>;
  getVaultKey(options: { userId: string }): Promise<{
    encryptedVaultKey: string;
    salt: string;
    iv: string;
    recoveryEncryptedVaultKey: string;
    recoverySalt: string;
    recoveryIv: string;
  }>;
  close(): Promise<{ success: boolean }>;
}

// Database persistence is owned by the shared vault service. Keep the web
// adapter contract available for legacy unit fixtures, but do not register a
// Capacitor plugin until iOS and Android implementations exist.

// ==================== HushhAgentPlugin ====================
// Local agent runtime

export interface AgentResponse {
  response: string;
  sessionState?: Record<string, unknown>;
  collectedData?: Record<string, unknown>;
  isComplete: boolean;
  needsConsent: boolean;
  consentScope?: string;
  uiType?: "buttons" | "checkbox" | "text";
  options?: string[];
  allowCustom?: boolean;
  allowNone?: boolean;
  consentToken?: string;
  consentIssuedAt?: number;
  consentExpiresAt?: number;
}

export interface AgentInfo {
  id: string;
  name: string;
  port: number;
  available: boolean;
}

export interface HushhAgentPlugin {
  handleMessage(options: {
    message: string;
    userId: string;
    agentId?: string;
    sessionState?: Record<string, unknown>;
  }): Promise<AgentResponse>;
  classifyIntent(options: { message: string }): Promise<{
    hasDelegate: boolean;
    targetAgent: string;
    targetPort?: number;
    domain: string;
  }>;
  getAgentInfo(): Promise<{
    agents: AgentInfo[];
    version: string;
    protocolVersion: string;
  }>;
}

// The local intent runtime is a shared TypeScript service, not a native
// Capacitor plugin. Registration here would advertise an iOS/Android contract
// with no corresponding native implementation.

// ==================== HushhSyncPlugin ====================
// Handles local-cloud data synchronization

export interface SyncResult {
  success: boolean;
  pushedRecords: number;
  pulledRecords: number;
  conflicts: number;
  timestamp: number;
}

export interface SyncStatus {
  pendingCount: number;
  lastSyncTimestamp: number;
  hasPendingChanges: boolean;
}

export interface HushhSyncPlugin {
  /**
   * Full sync: push local changes then pull remote changes
   */
  sync(options?: { authToken?: string }): Promise<SyncResult>;

  /**
   * Push local changes to cloud
   */
  push(options?: {
    authToken?: string;
  }): Promise<{ success: boolean; pushedRecords: number }>;

  /**
   * Pull remote changes to local
   */
  pull(options?: {
    authToken?: string;
  }): Promise<{ success: boolean; pulledRecords: number }>;

  /**
   * Sync a specific user's vault
   */
  syncVault(options: {
    userId: string;
    authToken?: string;
  }): Promise<{ success: boolean }>;

  /**
   * Get current sync status
   */
  getSyncStatus(): Promise<SyncStatus>;
}

export const HushhSync = registerPlugin<HushhSyncPlugin>("HushhSync", {
  web: () => import("./plugins/sync-web").then((m) => new m.HushhSyncWeb()),
});

// ==================== HushhNotificationsPlugin ====================
// Push notification token registration (FCM/APNs)

export interface HushhNotificationsPlugin {
  /** OS presentation settings only; registered tokens do not prove audible alerts. */
  getNotificationSettings(): Promise<{ alertsEnabled: boolean; soundsEnabled: boolean; emergencySoundEnabled: boolean; chatAlertsEnabled?: boolean; chatSoundsEnabled?: boolean; dailyBriefsAlertsEnabled?: boolean; dailyBriefsSoundsEnabled?: boolean; emergencyAlarmSupported?: boolean; emergencyAlarmAuthorized?: boolean }>;
  requestEmergencySmsAlarmPermission(): Promise<{ supported: boolean; authorized: boolean }>;
  getPendingEmergencySmsAlarms(options: { userId: string; grantIds?: string[] }): Promise<{ grantIds: string[]; acknowledgedGrantIds: string[] }>;
  addListener(eventName: "emergencySmsAcknowledged", listener: (event: { userId: string; grantId: string }) => void): Promise<PluginListenerHandle>;
  /** expiresAt admits a fresh bridge start. An admitted alarm ends on acknowledgement or owner disposal. Legacy alarmExpiresAt is ignored. */
  playEmergencySmsCue(options: { userId: string; grantId: string; expiresAt: number; alarmExpiresAt?: number }): Promise<{ played: boolean; acknowledged?: boolean }>;
  stopEmergencySmsCue(options: { userId?: string; grantId?: string }): Promise<void>;
  setActiveChat(options: { tag: string; keyId: string }): Promise<void>;
  deletePushToken(): Promise<void>;
  prepareNotificationKey(options: { userId: string; deviceId: string }): Promise<{ deviceId: string; keyId: string; publicKey: string }>;
  clearNotificationKey(options: { userId: string; deleteAlarmReceipts?: boolean }): Promise<void>;
  clearChatNotifications(options: { threadId: string; keyId: string; sequence?: number; before?: number; messageId?: string; badgeCount?: number; badgeVersion?: number }): Promise<void>;
  setBadgeCount?(options: { count: number }): Promise<{ ok: boolean }>;
  /**
   * Register push notification token for consent notifications.
   * Next.js source of truth: POST /api/notifications/register
   * Backend: POST /api/notifications/register
   */
  registerPushToken(options: {
    userId: string;
    token: string;
    platform: "web" | "ios" | "android";
    idToken: string; // Firebase ID token
    backendUrl?: string;
    deviceId?: string;
    previewKeyId?: string;
    previewPublicKey?: string;
    timeZone?: string;
  }): Promise<{ success: boolean; registered?: boolean; degraded?: boolean }>;

  /**
   * Unregister push notification token(s).
   * Next.js source of truth: DELETE /api/notifications/unregister
   * Backend: DELETE /api/notifications/unregister
   */
  unregisterPushToken(options: {
    userId: string;
    idToken: string; // Firebase ID token
    platform?: "web" | "ios" | "android";
    backendUrl?: string;
    deviceId?: string;
  }): Promise<{ success: boolean }>;
}

export const HushhNotifications = registerPlugin<HushhNotificationsPlugin>(
  "HushhNotifications",
  {
    web: () =>
      import("./plugins/notifications-web").then(
        (m) => new m.HushhNotificationsWeb(),
      ),
  },
);

// ==================== HushhLocationPlugin ====================
// Foreground-only location capture for One Location Agent.

export type HushhLocationPermissionState = {
  state: "granted" | "denied" | "prompt" | "restricted" | "unavailable";
  precise: boolean | null;
  background: "foreground-only" | "available" | "restricted" | "unavailable";
  locationServicesEnabled?: boolean | null;
};

export type BackgroundShareGrant = {
  grantId: string;
  recipientKeyId: string;
  recipientPublicKeyJwk: JsonWebKey;
  expiresAtMs?: number;
  precision?: "precise" | "approximate" | "city";
  publicationContext?:
    | "private_background"
    | "private_foreground"
    | "foreground_map_visible";
};

export type BackgroundShareSession = {
  vaultOwnerToken: string;
  backendBaseUrl: string;
  grants: BackgroundShareGrant[];
  minMoveMeters: number;
  minIntervalMs: number;
  precision?: "precise" | "approximate" | "city";
  publicationContext?:
    | "private_background"
    | "private_foreground"
    | "foreground_map_visible";
};

export interface HushhLocationPlugin {
  addListener(
    eventName: "backgroundShareStopped",
    listenerFunc: () => void,
  ): Promise<PluginListenerHandle>;
  getPermissionState(): Promise<HushhLocationPermissionState>;
  requestLocationPermission(): Promise<HushhLocationPermissionState>;
  /** iOS: prompt for the "Always Allow" upgrade. No-op elsewhere. */
  requestAlwaysAuthorization(): Promise<HushhLocationPermissionState>;
  openAppSettings(): Promise<{
    opened: boolean;
    sourcePlatform: "web" | "ios" | "android" | "native";
  }>;
  openNotificationSettings?(): Promise<{
    opened: boolean;
    sourcePlatform: "web" | "ios" | "android" | "native";
  }>;
  openLocationSettings(): Promise<{
    opened: boolean;
    sourcePlatform: "web" | "ios" | "android" | "native";
  }>;
  getCurrentPosition(options?: {
    enableHighAccuracy?: boolean;
    timeoutMs?: number;
    /** Let an urgent web capture start its fresh network fallback earlier. */
    fastNetworkFallback?: boolean;
    /** True when the account has already produced a fix in this browser (e.g. Safari where Permissions API returns "prompt"). */
    knownGranted?: boolean;
  }): Promise<{
    latitude: number;
    longitude: number;
    accuracyM: number | null;
    capturedAt: string;
    sourcePlatform: "web" | "ios" | "android" | "native";
  }>;
  /**
   * Continuous, movement-driven location tracking. The callback fires every
   * time the device reports a new position (e.g. as the user walks/drives),
   * powering true live location instead of a fixed-interval re-fetch. Returns a
   * watch id to pass back to `clearWatch`. Foreground-only.
   */
  watchPosition(
    options: {
      enableHighAccuracy?: boolean;
      timeoutMs?: number;
    },
    callback: (
      point: {
        latitude: number;
        longitude: number;
        accuracyM: number | null;
        capturedAt: string;
        sourcePlatform: "web" | "ios" | "android" | "native";
      } | null,
      error?: { message: string; code?: number } | null,
    ) => void,
  ): Promise<string>;
  /** Stop a `watchPosition` subscription started with the returned id. */
  clearWatch(options: { id: string }): Promise<void>;
  /**
   * Start native background publishing for the given share session. iOS only:
   * requires Always authorization. Returns { started:false, reason } when
   * unavailable (web, missing permission). Foreground JS keeps publishing too;
   * native takes over while the app is backgrounded.
   */
  startBackgroundShare(
    session: BackgroundShareSession,
  ): Promise<{ started: boolean; reason?: string }>;
  /** Stop native background publishing. Safe to call when not started. */
  stopBackgroundShare(): Promise<void>;
}

export const HushhLocation = registerPlugin<HushhLocationPlugin>(
  "HushhLocation",
  {
    web: () =>
      import("./plugins/location-web").then((m) => new m.HushhLocationWeb()),
  },
);

// ==================== HushhContactsPlugin ====================
// Contact-book permission and read-only contact lookup for Connect matching.

export type HushhContactsPermissionState = {
  /**
   * `limited` is iOS 17+ partial contact access: the read succeeds but only
   * returns the subset the user picked, so an empty match is not evidence that
   * nobody matched. `denied` means the OS will not prompt again and the only
   * route forward is `openAppSettings`.
   */
  state:
    "granted" | "limited" | "denied" | "prompt" | "restricted" | "unavailable";
};

export type HushhContactRecord = {
  id?: string | null;
  displayName?: string | null;
  phoneNumbers: string[];
  emailAddresses?: string[];
  /** Local source provenance: invalid phone entries are not email-only cards. */
  hasPhoneEntries?: boolean;
};

export type HushhContactsReadResult = {
  contacts: HushhContactRecord[];
  /**
   * Where the contacts came from.
   *
   * `google` is not a platform in the Capacitor sense — it is a different
   * ACCOUNT on the same platform, read in the browser through the People API.
   * It is a member here because everything downstream keys off this field, and
   * folding a Google read into `web` would route it to the partial-read remedy
   * ("Check more"), whose action re-runs the picker and returns the identical
   * set.
   */
  sourcePlatform: "web" | "ios" | "android" | "native" | "google";
  /**
   * ISO-3166 alpha-2 region the device believes it is in (SIM, then network,
   * then locale). National-format contact numbers are meaningless without it —
   * `9876543210` is a valid mobile in a dozen countries.
   */
  defaultRegion?: string | null;
  /** True when only a user-selected subset of contacts was visible (iOS 17+). */
  limited?: boolean;
  /** True when `limit` cut the read short, so matching saw a partial book. */
  truncated?: boolean;
  /** Contacts holding at least one phone number, before `limit` was applied. */
  totalAvailable?: number;
};

export interface HushhContactsPlugin {
  getPermissionState(): Promise<HushhContactsPermissionState>;
  /**
   * Prompt for contact access without reading anything. Lets a surface prime
   * the permission at a moment the user understands, instead of the OS sheet
   * appearing mid-sync.
   */
  requestPermission(): Promise<HushhContactsPermissionState>;
  /** Open this app's OS settings page — the only recovery from `denied`. */
  openAppSettings(): Promise<{ opened: boolean }>;
  readContacts(options?: { limit?: number }): Promise<HushhContactsReadResult>;
}

export const HushhContacts = registerPlugin<HushhContactsPlugin>(
  "HushhContacts",
  {
    web: () =>
      import("./plugins/contacts-web").then((m) => new m.HushhContactsWeb()),
  },
);

// ==================== HushhPersonalKnowledgeModelPlugin ====================
// PKM operations for dynamic domain/attribute management

export { HushhPersonalKnowledgeModel } from "./personal-knowledge-model";
export type { HushhPersonalKnowledgeModelPlugin } from "./personal-knowledge-model";

// ==================== Export all ====================

export * from "./types";
export * from "./account";
