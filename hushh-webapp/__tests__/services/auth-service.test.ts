const notificationPrivacy = vi.hoisted(() => ({ clear: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/notifications/fcm-service", () => ({ clearLocalChatNotificationState: notificationPrivacy.clear }));
const signupToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/google-signup-token", () => ({
  requestGoogleSignupToken: signupToken,
  googleSignupConfigured: () => Boolean(process.env.NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID),
}));
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_CONFLICT_COPY, resolvePhoneFailureMessage } from "@/lib/auth/phone-conflict-copy";

const {
  mockAuth,
  mockFirebaseAuthentication,
  mockHushhAuth,
  mockCapacitor,
  mockPhoneAuthProvider,
  mockPhoneAuthCredential,
  mockUpdatePhoneNumber,
  mockLinkWithCredential,
  mockSignInWithCredential,
  mockFirebaseSignOut,
  mockOAuthAddScope,
  mockSetPersistence,
  mockGetAuth,
  mockGetApps,
  mockInitializeApp,
  mockFirebaseApp,
  mockPhoneClaimAuth,
  mockSignInWithPopup,
  mockReauthenticateWithPopup,
  mockLinkWithPopup,
  mockGoogleCredentialFromResult,
  mockGoogleSetCustomParameters,
} = vi.hoisted(() => ({
  mockFirebaseApp: {
    name: "[DEFAULT]",
    options: {
      projectId: "demo-project",
      apiKey: "demo-key",
    },
  },
  mockPhoneClaimAuth: {
    app: {
      name: "hushh-phone-claim",
    },
  },
  mockAuth: {
    app: { options: { projectId: "demo-project", apiKey: "demo-key" } },
    currentUser: null as any,
    onAuthStateChanged: vi.fn(),
  },
  mockFirebaseAuthentication: {
    addListener: vi.fn(),
    confirmVerificationCode: vi.fn(),
    getCurrentUser: vi.fn(),
    getIdToken: vi.fn(),
    getIdTokenResult: vi.fn(),
    signInWithCustomToken: vi.fn(),
    signInWithGoogle: vi.fn(),
    signInWithEmailAndPassword: vi.fn(),
    linkWithPhoneNumber: vi.fn(),
    unlink: vi.fn(),
  },
  mockHushhAuth: {
    authorizeGoogleContacts: vi.fn(),
    reauthenticateGoogleIdentity: vi.fn(),
    getCurrentUser: vi.fn(),
    getIdToken: vi.fn(),
    signOut: vi.fn(),
    signIn: vi.fn(),
    signInWithApple: vi.fn(),
  },
  mockCapacitor: {
    isNativePlatform: vi.fn(() => true),
    getPlatform: vi.fn(() => "ios"),
  },
  mockPhoneAuthProvider: vi.fn(),
  mockPhoneAuthCredential: { fromJSON: vi.fn() },
  mockUpdatePhoneNumber: vi.fn(),
  mockLinkWithCredential: vi.fn(),
  mockSignInWithCredential: vi.fn(),
  mockFirebaseSignOut: vi.fn(),
  mockOAuthAddScope: vi.fn(),
  mockSetPersistence: vi.fn(),
  mockGetAuth: vi.fn(),
  mockGetApps: vi.fn(),
  mockInitializeApp: vi.fn(),
  mockSignInWithPopup: vi.fn(),
  mockReauthenticateWithPopup: vi.fn(),
  mockLinkWithPopup: vi.fn(),
  mockGoogleCredentialFromResult: vi.fn(),
  mockGoogleSetCustomParameters: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: mockCapacitor,
}));

vi.mock("sonner", () => ({
  toast: {
    loading: vi.fn(() => "toast-id"),
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock("@/lib/firebase/config", () => ({
  app: mockFirebaseApp,
  auth: mockAuth,
}));

vi.mock("firebase/app", () => ({
  getApps: mockGetApps,
  initializeApp: mockInitializeApp,
}));

vi.mock("firebase/auth", () => ({
  getAdditionalUserInfo: (result: { additionalUserInfo?: unknown }) => result.additionalUserInfo ?? null,
  GoogleAuthProvider: Object.assign(
    function GoogleAuthProvider() {
      return { setCustomParameters: mockGoogleSetCustomParameters, addScope: mockOAuthAddScope };
    },
    {
      credential: vi.fn(),
      credentialFromResult: mockGoogleCredentialFromResult,
    },
  ),
  getAuth: mockGetAuth,
  inMemoryPersistence: "in-memory-persistence",
  OAuthProvider: function OAuthProvider(providerId: string) {
    return { providerId, addScope: mockOAuthAddScope, setCustomParameters: vi.fn() };
  },
  PhoneAuthCredential: mockPhoneAuthCredential,
  PhoneAuthProvider: Object.assign(mockPhoneAuthProvider, {
    credential: vi.fn(),
  }),
  linkWithCredential: mockLinkWithCredential,
  setPersistence: mockSetPersistence,
  signInWithCredential: mockSignInWithCredential,
  signInWithCustomToken: vi.fn(),
  signInWithPopup: mockSignInWithPopup,
  reauthenticateWithPopup: mockReauthenticateWithPopup,
  linkWithPopup: mockLinkWithPopup,
  signOut: mockFirebaseSignOut,
  onAuthStateChanged: vi.fn(),
  updatePhoneNumber: mockUpdatePhoneNumber,
}));

vi.mock("@capacitor-firebase/authentication", () => ({
  FirebaseAuthentication: mockFirebaseAuthentication,
  ProviderId: {
    PHONE: "phone",
  },
}));

vi.mock("@/lib/capacitor", () => ({
  HushhAuth: mockHushhAuth,
}));

import { FirebaseAuthentication } from "@capacitor-firebase/authentication";
import {
  GoogleAuthProvider,
  linkWithCredential,
  onAuthStateChanged,
  PhoneAuthProvider,
  setPersistence,
  signInWithCredential,
  signOut as firebaseSignOut,
} from "firebase/auth";
import { HushhAuth } from "@/lib/capacitor";
import { AuthService } from "@/lib/services/auth-service";

function createIdToken(
  expiresInSeconds: number,
  subject = "test-user",
): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = btoa(
    JSON.stringify({
      sub: subject,
      exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
    }),
  );
  return `${header}.${payload}.signature`;
}

function enableLocalDevPhoneTest() {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "development");
  vi.stubEnv(
    "NEXT_PUBLIC_FIREBASE_PHONE_AUTH_DISABLE_APP_VERIFICATION",
    "true",
  );
  vi.stubEnv(
    "NEXT_PUBLIC_FIREBASE_PHONE_AUTH_LOCAL_TEST_PHONE",
    "+12025550100",
  );
  vi.stubEnv("NEXT_PUBLIC_FIREBASE_PHONE_AUTH_LOCAL_TEST_CODE", "000000");
  vi.stubGlobal("window", {
    location: {
      hostname: "localhost",
      host: "localhost:3001",
    },
  });
}

describe("AuthService.reauthenticateGoogleIdentity", () => {
  const currentUser = () => ({
    uid: "recipient",
    providerData: [{ providerId: "google.com" }],
    getIdToken: vi.fn().mockResolvedValue("fresh-firebase-proof"),
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    mockAuth.currentUser = currentUser();
    mockReauthenticateWithPopup.mockResolvedValue({ user: mockAuth.currentUser });
  });
  it("opens reauthentication synchronously for the existing user, never signs in another account", async () => {
    const pending = AuthService.reauthenticateGoogleIdentity("recipient", () => true);
    expect(mockReauthenticateWithPopup).toHaveBeenCalledWith(mockAuth.currentUser, expect.any(Object));
    await expect(pending).resolves.toBe("fresh-firebase-proof");
    expect(mockAuth.currentUser.getIdToken).toHaveBeenCalledWith(true);
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
    expect(mockSignInWithCredential).not.toHaveBeenCalled();
    expect(mockFirebaseSignOut).not.toHaveBeenCalled();
  });
  it.each([
    ["auth/popup-closed-by-user", "identity_cancelled"],
    ["auth/popup-blocked", "identity_popup_blocked"],
    ["auth/user-mismatch", "identity_mismatch"],
    ["auth/unknown", "identity_verification_failed"],
  ])("redacts provider errors (%s)", async (code, expected) => {
    mockReauthenticateWithPopup.mockRejectedValueOnce({ code, message: "secret-provider-value" });
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => true)).rejects.toThrow(expected);
    expect(mockAuth.currentUser.getIdToken).not.toHaveBeenCalled();
    expect(mockFirebaseSignOut).not.toHaveBeenCalled();
  });
  it("rejects a mismatched result before reading its token", async () => {
    const other = { ...currentUser(), uid: "other" };
    mockReauthenticateWithPopup.mockResolvedValueOnce({ user: other });
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => true)).rejects.toThrow("identity_mismatch");
    expect(other.getIdToken).not.toHaveBeenCalled();
  });
  it("does not begin a popup for a stale or non-Google identity", async () => {
    await expect(AuthService.reauthenticateGoogleIdentity("other", () => true)).rejects.toThrow("google_identity_required");
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => false)).rejects.toThrow("session_changed");
    mockAuth.currentUser.providerData = [];
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => true)).rejects.toThrow("google_identity_required");
    expect(mockReauthenticateWithPopup).not.toHaveBeenCalled();
  });
  it("suppresses a late proof after lock or same-UID session replacement", async () => {
    let current = true;
    mockReauthenticateWithPopup.mockImplementationOnce(async () => {
      current = false;
      return { user: mockAuth.currentUser };
    });
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => current)).rejects.toThrow("session_changed");
    expect(mockAuth.currentUser.getIdToken).not.toHaveBeenCalled();
    mockReauthenticateWithPopup.mockImplementationOnce(async () => {
      const previous = mockAuth.currentUser;
      mockAuth.currentUser = currentUser();
      return { user: previous };
    });
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => true)).rejects.toThrow("session_changed");
  });
  it("rechecks the session after the fresh token resolves", async () => {
    let current = true;
    mockAuth.currentUser.getIdToken.mockImplementationOnce(async () => {
      current = false;
      return "must-not-escape";
    });
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => current)).rejects.toThrow("session_changed");
  });
});

describe("AuthService native same-user Google proof", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCapacitor.isNativePlatform.mockReturnValue(true);
    mockAuth.currentUser = null; // The JS observer is not the native authority.
    mockHushhAuth.reauthenticateGoogleIdentity.mockResolvedValue({
      userId: "recipient", idToken: "fresh-native-proof",
    });
  });
  it.each(["ios", "android"])("uses the additive bridge on %s without replacing sign-in", async (platform) => {
    mockCapacitor.getPlatform.mockReturnValue(platform);
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => true)).resolves.toBe("fresh-native-proof");
    expect(mockHushhAuth.reauthenticateGoogleIdentity).toHaveBeenCalledWith({ expectedUserId: "recipient" });
    expect(mockHushhAuth.signIn).not.toHaveBeenCalled();
    expect(mockHushhAuth.signOut).not.toHaveBeenCalled();
    expect(mockHushhAuth.getIdToken).not.toHaveBeenCalled();
    expect(mockFirebaseAuthentication.signInWithGoogle).not.toHaveBeenCalled();
    expect(mockReauthenticateWithPopup).not.toHaveBeenCalled();
  });
  it.each([
    [{ userId: "other", idToken: "do-not-release" }, "identity_mismatch"],
    [{ userId: "recipient", idToken: "" }, "identity_verification_failed"],
    [{ userId: "recipient", idToken: "   " }, "identity_verification_failed"],
    [{ userId: "recipient", idToken: 42 }, "identity_verification_failed"],
  ])("rejects malformed or mismatched native proof", async (value, expected) => {
    mockHushhAuth.reauthenticateGoogleIdentity.mockResolvedValueOnce(value);
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => true)).rejects.toThrow(expected);
  });
  it.each([
    ["identity_cancelled", "identity_cancelled"],
    ["identity_busy", "identity_busy"],
    ["identity_timeout", "identity_timeout"],
    ["google_identity_required", "google_identity_required"],
    ["session_changed", "session_changed"],
    ["UNIMPLEMENTED", "native_identity_unavailable"],
    ["UNAVAILABLE", "native_identity_unavailable"],
    ["SDK_PRIVATE_ERROR", "identity_verification_failed"],
  ])("redacts %s without falling back to sign-in", async (code, expected) => {
    mockHushhAuth.reauthenticateGoogleIdentity.mockRejectedValueOnce({ code, message: "private-provider-detail" });
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => true)).rejects.toThrow(expected);
    expect(mockHushhAuth.signIn).not.toHaveBeenCalled();
    expect(mockHushhAuth.signOut).not.toHaveBeenCalled();
  });
  it("does not launch when locked and suppresses proof that arrives after lock", async () => {
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => false)).rejects.toThrow("session_changed");
    expect(mockHushhAuth.reauthenticateGoogleIdentity).not.toHaveBeenCalled();
    let current = true;
    mockHushhAuth.reauthenticateGoogleIdentity.mockImplementationOnce(async () => {
      current = false;
      return { userId: "recipient", idToken: "late-proof" };
    });
    await expect(AuthService.reauthenticateGoogleIdentity("recipient", () => current)).rejects.toThrow("session_changed");
  });
  it("bounds an older shell's missing-method hang without fallback or late proof release", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: { userId: string; idToken: string }) => void;
      mockHushhAuth.reauthenticateGoogleIdentity.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const result = AuthService.reauthenticateGoogleIdentity("recipient", () => true);
      const rejected = expect(result).rejects.toThrow("identity_timeout");
      await vi.advanceTimersByTimeAsync(125_000);
      await rejected;
      finish({ userId: "recipient", idToken: "late-proof" });
      await Promise.resolve();
      expect(mockHushhAuth.getIdToken).not.toHaveBeenCalled();
      expect(mockHushhAuth.signIn).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AuthService.signOut", () => {
  it("scopes local notification cleanup to the departing owner", async () => {
    notificationPrivacy.clear.mockResolvedValue(undefined);
    await AuthService.signOut("departing-owner");
    expect(notificationPrivacy.clear).toHaveBeenCalledWith("departing-owner");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(HushhAuth.signOut).mockResolvedValue(undefined);
    vi.mocked(firebaseSignOut).mockResolvedValue(undefined);
  });

  it("clears native and Firebase JS auth stores", async () => {
    await expect(AuthService.signOut()).resolves.toBeUndefined();

    expect(HushhAuth.signOut).toHaveBeenCalledTimes(1);
    expect(firebaseSignOut).toHaveBeenCalledWith(mockAuth);
  });

  it("still clears Firebase JS auth when native sign-out rejects", async () => {
    vi.mocked(HushhAuth.signOut).mockRejectedValue(
      new Error("native keychain unavailable"),
    );

    await expect(AuthService.signOut()).rejects.toThrow(
      "One or more authentication stores failed to sign out",
    );
    expect(firebaseSignOut).toHaveBeenCalledWith(mockAuth);
  });

  it("still clears native auth when Firebase JS sign-out rejects", async () => {
    vi.mocked(firebaseSignOut).mockRejectedValue(
      new Error("firebase persistence unavailable"),
    );

    await expect(AuthService.signOut()).rejects.toThrow(
      "One or more authentication stores failed to sign out",
    );
    expect(HushhAuth.signOut).toHaveBeenCalledTimes(1);
  });
});

describe("AuthService native custom-token continuity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCapacitor.isNativePlatform.mockReturnValue(true);
    mockAuth.currentUser = null;
  });

  it("does not call native token providers in a signed-out browser", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);

    await expect(AuthService.getIdToken()).resolves.toBeNull();

    expect(FirebaseAuthentication.getIdToken).not.toHaveBeenCalled();
    expect(HushhAuth.getIdToken).not.toHaveBeenCalled();
  });

  it("falls back to the iOS keychain token when FirebaseAuthentication fails", async () => {
    const keychainToken = createIdToken(60 * 60);
    vi.mocked(FirebaseAuthentication.getIdToken).mockRejectedValue(
      new Error("firebase plugin session unavailable"),
    );
    vi.mocked(HushhAuth.getIdToken).mockResolvedValue({
      idToken: keychainToken,
    } as any);

    await expect(AuthService.getIdToken()).resolves.toBe(keychainToken);
    expect(HushhAuth.getIdToken).toHaveBeenCalledTimes(1);
  });

  it("uses HushhAuth when FirebaseAuthentication has no token", async () => {
    const keychainToken = createIdToken(60 * 60);
    vi.mocked(FirebaseAuthentication.getIdToken).mockResolvedValue({
      token: null,
    } as any);
    vi.mocked(HushhAuth.getIdToken).mockResolvedValue({
      idToken: keychainToken,
    } as any);

    await expect(AuthService.getIdToken()).resolves.toBe(keychainToken);
  });

  it("passes strict force-refresh intent to every live native provider", async () => {
    const firebaseOutage = Object.assign(new Error("network unavailable"), {
      code: "auth/network-request-failed",
    });
    vi.mocked(FirebaseAuthentication.getIdToken).mockRejectedValue(
      firebaseOutage,
    );
    vi.mocked(HushhAuth.getIdToken).mockResolvedValue({
      idToken: null,
    } as any);

    await expect(AuthService.getIdToken(true)).rejects.toBe(firebaseOutage);
    expect(FirebaseAuthentication.getIdToken).toHaveBeenCalledWith({
      forceRefresh: true,
    });
    expect(HushhAuth.getIdToken).toHaveBeenCalledWith({
      forceRefresh: true,
    });
  });

  it("rethrows a terminal native Firebase error without consulting a local fallback", async () => {
    const deletedUserError = Object.assign(new Error("User was deleted"), {
      code: "auth/user-not-found",
    });
    vi.mocked(FirebaseAuthentication.getIdToken).mockRejectedValue(
      deletedUserError,
    );

    await expect(AuthService.getIdToken(true)).rejects.toBe(deletedUserError);
    expect(HushhAuth.getIdToken).not.toHaveBeenCalled();
  });
});

describe("AuthService.getIdTokenWithRetry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    mockAuth.currentUser = null;
  });

  it("returns the token immediately when the session is already restored", async () => {
    mockAuth.currentUser = {
      getIdToken: vi.fn().mockResolvedValue("ready-token"),
    } as any;

    await expect(AuthService.getIdTokenWithRetry()).resolves.toBe(
      "ready-token",
    );
    expect(mockAuth.currentUser.getIdToken).toHaveBeenCalledTimes(1);
  });

  it("retries once after a short wait when the session is still restoring", async () => {
    const getIdToken = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("restored-token");
    mockAuth.currentUser = { getIdToken } as any;

    const result = await AuthService.getIdTokenWithRetry({ delayMs: 1 });

    expect(result).toBe("restored-token");
    expect(getIdToken).toHaveBeenCalledTimes(2);
  });

  it("gives up after the bounded retry instead of looping forever", async () => {
    mockAuth.currentUser = null;

    const result = await AuthService.getIdTokenWithRetry({
      retries: 1,
      delayMs: 1,
    });

    expect(result).toBeNull();
  });

  it.each(["ios", "android"])("accepts an owner-bound native token on %s without a JS user", async (platform) => {
    mockCapacitor.isNativePlatform.mockReturnValue(true);
    mockCapacitor.getPlatform.mockReturnValue(platform);
    const token = createIdToken(3600, "native-owner");
    vi.mocked(FirebaseAuthentication.getIdToken).mockResolvedValueOnce({ token } as any);
    await expect(AuthService.getIdTokenWithRetry({ expectedUserId: "native-owner" })).resolves.toBe(token);
  });

  it("rejects a stale JS account token even while another owner is validated", async () => {
    const getIdToken = vi.fn().mockResolvedValue(createIdToken(3600, "other-owner"));
    mockAuth.currentUser = { getIdToken } as any;
    await expect(AuthService.getIdTokenWithRetry({ expectedUserId: "native-owner", delayMs: 1 })).resolves.toBeNull();
    expect(getIdToken).toHaveBeenCalledTimes(2);
  });
});

describe("AuthService.restoreNativeSession", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    mockCapacitor.isNativePlatform.mockReturnValue(true);
    mockCapacitor.getPlatform.mockReturnValue("ios");
    mockAuth.currentUser = null;
    mockAuth.app.options = { ...mockFirebaseApp.options };
    mockAuth.onAuthStateChanged.mockReset();
    mockGetApps.mockReturnValue([mockFirebaseApp] as any);
    mockInitializeApp.mockReturnValue(mockFirebaseApp as any);
    mockGetAuth.mockReturnValue(mockPhoneClaimAuth as any);
    vi.mocked(setPersistence).mockResolvedValue(undefined);
    vi.mocked(signInWithCredential).mockReset();
    vi.mocked(firebaseSignOut).mockResolvedValue(undefined);
    vi.mocked(onAuthStateChanged).mockImplementation(((_auth, next) => {
      next(null);
      return vi.fn();
    }) as any);
    mockPhoneAuthProvider.mockImplementation(function () {
      return {
        verifyPhoneNumber: vi.fn(),
      };
    });
    vi.mocked(FirebaseAuthentication.getCurrentUser).mockResolvedValue({
      user: null,
    } as any);
    vi.mocked(FirebaseAuthentication.getIdToken).mockResolvedValue({
      token: null,
    } as any);
    vi.mocked(FirebaseAuthentication.addListener).mockResolvedValue({
      remove: vi.fn().mockResolvedValue(undefined),
    } as any);
    vi.mocked(FirebaseAuthentication.confirmVerificationCode).mockResolvedValue(
      {} as any,
    );
    vi.mocked(FirebaseAuthentication.linkWithPhoneNumber).mockResolvedValue(
      undefined as any,
    );
    vi.mocked(FirebaseAuthentication.unlink).mockResolvedValue({
      user: null,
    } as any);
    vi.mocked(HushhAuth.getCurrentUser).mockResolvedValue({
      user: null,
    } as any);
    vi.mocked(HushhAuth.getIdToken).mockResolvedValue({ idToken: null } as any);
  });

  it("reads the native linked phone for recovery even when Firebase JS has a cached user", async () => {
    mockAuth.currentUser = { uid: "native-owner", phoneNumber: null } as any;
    vi.mocked(FirebaseAuthentication.getCurrentUser).mockResolvedValue({ user: { uid: "native-owner", phoneNumber: "+16505550101" } } as any);
    vi.mocked(FirebaseAuthentication.getIdToken).mockResolvedValue({ token: createIdToken(3600, "native-owner") } as any);
    const restored = await AuthService.restoreNativeSession({ nativeOnly: true });
    expect(restored?.uid).toBe("native-owner");
    expect(restored?.phoneNumber).toBe("+16505550101");
    expect(FirebaseAuthentication.getCurrentUser).toHaveBeenCalledOnce();
    expect(mockAuth.onAuthStateChanged).not.toHaveBeenCalled();
  });

  it("does not substitute a cached JS identity when native recovery finds no session", async () => {
    mockAuth.currentUser = { uid: "cached-owner", phoneNumber: "+16505550101" } as any;
    vi.mocked(FirebaseAuthentication.getCurrentUser).mockResolvedValue({ user: null } as any);
    vi.mocked(HushhAuth.getCurrentUser).mockResolvedValue({ user: null } as any);
    expect(await AuthService.restoreNativeSession({ nativeOnly: true })).toBeNull();
  });

  it("cleans up a synchronously restored Firebase JS listener", async () => {
    const unsubscribe = vi.fn();
    const firebaseUser = {
      uid: "firebase-js-user",
      getIdToken: vi.fn(),
    } as any;
    vi.mocked(onAuthStateChanged).mockImplementation(((_auth, next) => {
      next(firebaseUser);
      return unsubscribe;
    }) as any);

    const restoredUser = await AuthService.restoreNativeSession();

    expect(restoredUser).toBe(firebaseUser);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(FirebaseAuthentication.getCurrentUser).not.toHaveBeenCalled();
  });

  it("restores a native session from HushhAuth when FirebaseAuthentication has no current user", async () => {
    const keychainToken = createIdToken(60 * 60, "ios-apple-user");
    vi.mocked(HushhAuth.getCurrentUser).mockResolvedValue({
      user: {
        uid: "ios-apple-user",
        email: "kai@hushh.ai",
        displayName: "Kai",
        photoUrl: "https://example.com/kai.png",
        emailVerified: true,
      },
    } as any);
    vi.mocked(HushhAuth.getIdToken).mockResolvedValue({
      idToken: keychainToken,
    } as any);
    vi.mocked(FirebaseAuthentication.getIdToken).mockRejectedValue(
      new Error("firebase token unavailable"),
    );

    const restoredUser = await AuthService.restoreNativeSession();

    expect(restoredUser?.uid).toBe("ios-apple-user");
    await expect(restoredUser?.getIdToken()).resolves.toBe(keychainToken);
  });

  it.each(["google.com", "apple.com"])(
    "preserves linked %s identity instead of the native SDK's generic firebase provider",
    async (providerId) => {
      vi.mocked(FirebaseAuthentication.getCurrentUser).mockResolvedValue({
        user: {
          uid: "native-provider-user",
          email: "owner@example.test",
          providerId: "firebase",
          // Native Firebase includes its internal provider before linked ones.
          providerData: [{ providerId: "firebase" }, { providerId }],
        },
      } as any);
      vi.mocked(FirebaseAuthentication.getIdToken).mockResolvedValue({
        token: createIdToken(60 * 60, "native-provider-user"),
      } as any);

      const restoredUser = await AuthService.restoreNativeSession();

      expect(restoredUser?.uid).toBe("native-provider-user");
      expect(restoredUser?.providerData[0]?.providerId).toBe(providerId);
      expect(FirebaseAuthentication.signInWithGoogle).not.toHaveBeenCalled();
      expect(HushhAuth.signOut).not.toHaveBeenCalled();
    },
  );

  it("uses a live native token provider for restored users instead of a frozen launch token", async () => {
    const launchToken = createIdToken(60 * 60, "ios-google-user");
    const freshToken = createIdToken(2 * 60 * 60, "ios-google-user");
    vi.mocked(FirebaseAuthentication.getCurrentUser).mockResolvedValue({
      user: {
        uid: "ios-google-user",
        email: "kai@hushh.ai",
        displayName: "Kai",
        photoUrl: "https://example.com/kai.png",
        emailVerified: true,
        phoneNumber: "+16505550101",
      },
    } as any);
    vi.mocked(FirebaseAuthentication.getIdToken)
      .mockResolvedValueOnce({ token: launchToken } as any)
      .mockResolvedValueOnce({ token: freshToken } as any);

    const restoredUser = await AuthService.restoreNativeSession();

    expect(restoredUser?.uid).toBe("ios-google-user");
    expect(restoredUser?.phoneNumber).toBe("+16505550101");
    await expect(restoredUser?.getIdToken(true)).resolves.toBe(freshToken);
    expect(FirebaseAuthentication.getIdToken).toHaveBeenNthCalledWith(2, {
      forceRefresh: true,
    });
  });

  it("never returns the launch token when a restored user forces an unavailable refresh", async () => {
    const launchToken = createIdToken(60 * 60, "ios-cached-user");
    const refreshError = Object.assign(new Error("native auth offline"), {
      code: "auth/network-request-failed",
    });
    vi.mocked(HushhAuth.getCurrentUser).mockResolvedValue({
      user: {
        uid: "ios-cached-user",
        email: "cached@hushh.ai",
        displayName: "Cached",
        photoUrl: "",
        emailVerified: true,
      },
    } as any);
    vi.mocked(HushhAuth.getIdToken)
      .mockResolvedValueOnce({ idToken: launchToken } as any)
      .mockRejectedValueOnce(refreshError);
    vi.mocked(FirebaseAuthentication.getIdToken).mockRejectedValue(
      refreshError,
    );

    const restoredUser = await AuthService.restoreNativeSession();

    expect(restoredUser?.uid).toBe("ios-cached-user");
    await expect(restoredUser?.getIdToken(true)).rejects.toBe(refreshError);
    expect(HushhAuth.getIdToken).toHaveBeenLastCalledWith({
      forceRefresh: true,
    });
  });

  it("never validates a restored native user with another UID's token", async () => {
    const otherUsersToken = createIdToken(60 * 60, "other-user");
    vi.mocked(FirebaseAuthentication.getCurrentUser).mockResolvedValue({
      user: {
        uid: "restored-user",
        email: "restored@example.test",
        displayName: "Restored",
        photoUrl: "",
        emailVerified: true,
      },
    } as any);
    vi.mocked(FirebaseAuthentication.getIdToken).mockResolvedValue({
      token: otherUsersToken,
    } as any);

    const restoredUser = await AuthService.restoreNativeSession();

    expect(restoredUser?.uid).toBe("restored-user");
    await expect(restoredUser?.getIdToken(true)).rejects.toMatchObject({
      code: "auth/invalid-user-token",
      userId: "restored-user",
    });
  });

  it("propagates a typed terminal cold-restore failure with its UID", async () => {
    const terminalError = Object.assign(new Error("user missing"), {
      code: "auth/user-not-found",
    });
    vi.mocked(FirebaseAuthentication.getCurrentUser).mockResolvedValue({
      user: {
        uid: "deleted-native-user",
        email: "deleted@example.test",
        displayName: "Deleted",
        photoUrl: "",
        emailVerified: true,
      },
    } as any);
    vi.mocked(FirebaseAuthentication.getIdToken).mockRejectedValue(
      terminalError,
    );

    await expect(AuthService.restoreNativeSession()).rejects.toMatchObject({
      userId: "deleted-native-user",
      cause: terminalError,
    });
    expect(HushhAuth.getCurrentUser).not.toHaveBeenCalled();
  });

  it("does not restore a cached native user when the fallback token is missing or stale", async () => {
    vi.mocked(HushhAuth.getCurrentUser).mockResolvedValue({
      user: {
        uid: "ios-stale-user",
        email: "kai@hushh.ai",
        displayName: "Kai",
        photoUrl: "https://example.com/kai.png",
        emailVerified: true,
      },
    } as any);
    vi.mocked(HushhAuth.getIdToken).mockResolvedValue({
      idToken:
        "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjEwLCJzdWIiOiJpb3Mtc3RhbGUtdXNlciJ9.signature",
    } as any);

    const restoredUser = await AuthService.restoreNativeSession();

    expect(restoredUser).toBeNull();
  });

  it("starts web phone replacement verification with PhoneAuthProvider", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    const verifyPhoneNumber = vi.fn().mockResolvedValue("verification-id");
    mockPhoneAuthProvider.mockImplementation(function () {
      return {
        verifyPhoneNumber,
      };
    });
    mockAuth.currentUser = {
      uid: "web-user",
      phoneNumber: "+16505550100",
    } as any;

    const result = await AuthService.startPhoneReplacementVerification(
      "+16505550101",
      {
        recaptchaVerifier: {} as any,
      },
    );

    expect(verifyPhoneNumber).toHaveBeenCalledWith(
      "+16505550101",
      expect.any(Object),
    );
    expect(result).toEqual({
      autoVerified: false,
      verificationId: "verification-id",
    });
  });

  it("starts web phone link verification with PhoneAuthProvider", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    const verifyPhoneNumber = vi.fn().mockResolvedValue("link-verification-id");
    mockPhoneAuthProvider.mockImplementation(function () {
      return {
        verifyPhoneNumber,
      };
    });
    mockAuth.currentUser = {
      uid: "web-user",
      phoneNumber: null,
    } as any;

    const result = await AuthService.startPhoneLinkVerification(
      "+16505550101",
      {
        recaptchaVerifier: {} as any,
      },
    );

    expect(verifyPhoneNumber).toHaveBeenCalledWith(
      "+16505550101",
      expect.any(Object),
    );
    expect(result).toEqual({
      autoVerified: false,
      verificationId: "link-verification-id",
    });
  });

  it("starts local dev phone verification without calling Firebase for the configured test phone", async () => {
    enableLocalDevPhoneTest();
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    const verifyPhoneNumber = vi
      .fn()
      .mockResolvedValue("firebase-verification-id");
    mockPhoneAuthProvider.mockImplementation(function () {
      return {
        verifyPhoneNumber,
      };
    });
    mockAuth.currentUser = {
      uid: "web-user",
      phoneNumber: null,
    } as any;

    const result = await AuthService.startPhoneLinkVerification(
      "+12025550100",
      {
        recaptchaVerifier: {} as any,
      },
    );

    expect(verifyPhoneNumber).not.toHaveBeenCalled();
    expect(result).toEqual({
      autoVerified: false,
      verificationId: "local-dev-phone:%2B12025550100",
    });
  });

  it("confirms local dev phone verification with the configured OTP", async () => {
    enableLocalDevPhoneTest();
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    mockAuth.currentUser = {
      uid: "web-user",
      phoneNumber: null,
    } as any;

    const verifiedUser = await AuthService.confirmLocalDevPhoneVerification({
      verificationCode: "000000",
      verificationId: "local-dev-phone:%2B12025550100",
    });

    expect(verifiedUser).toBe(mockAuth.currentUser);
  });

  it("normalizes Firebase SMS throttle errors during web phone verification", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    const verifyPhoneNumber = vi.fn().mockRejectedValue({
      code: "auth/too-many-requests",
      message: "Firebase: Error (auth/too-many-requests).",
    });
    mockPhoneAuthProvider.mockImplementation(function () {
      return {
        verifyPhoneNumber,
      };
    });
    mockAuth.currentUser = {
      uid: "web-user",
      phoneNumber: null,
    } as any;

    await expect(
      AuthService.startPhoneLinkVerification("+16505550101", {
        recaptchaVerifier: {} as any,
      }),
    ).rejects.toMatchObject({
      code: "too-many-requests",
      message:
        "Firebase is temporarily blocking SMS verification for this phone number or device after too many attempts. Wait before trying again, or use a different phone number.",
    });
  });

  it("normalizes duplicate live-account phone errors during web phone verification", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    const verifyPhoneNumber = vi.fn().mockRejectedValue({
      code: "auth/phone-number-already-exists",
      message: "Firebase: Error (auth/phone-number-already-exists).",
    });
    mockPhoneAuthProvider.mockImplementation(function () {
      return {
        verifyPhoneNumber,
      };
    });
    mockAuth.currentUser = {
      uid: "web-user",
      phoneNumber: null,
    } as any;

    await expect(
      AuthService.startPhoneLinkVerification("+16505550101", {
        recaptchaVerifier: {} as any,
      }),
    ).rejects.toMatchObject({
      code: "phone-number-already-exists",
      message:
        PHONE_CONFLICT_COPY.inApp,
    });
  });

  it.each(["link", "replacement"])("requires a native owner before starting a %s phone proof", async mode => {
    const proof = vi.spyOn(await import("@/lib/services/phone-deletion-verification"), "startManualPhoneProof")
      .mockRejectedValue(new Error("Unowned phone proof dispatched"));
    mockCapacitor.isNativePlatform.mockReturnValue(true);
    const cached = { uid: "native-user", phoneNumber: null };
    mockAuth.currentUser = cached;
    try {
      const start = mode === "link"
        ? AuthService.startPhoneLinkVerification("+16505550101", { resendCode: true })
        : AuthService.startPhoneReplacementVerification("+16505550101", { resendCode: true });
      await expect(start).rejects.toMatchObject({ code: "session_changed" });
      expect(proof).not.toHaveBeenCalled();
      expect(mockAuth.currentUser).toBe(cached);
      expect(FirebaseAuthentication.linkWithPhoneNumber).not.toHaveBeenCalled();
      expect(FirebaseAuthentication.unlink).not.toHaveBeenCalled();
      expect(signInWithCredential).not.toHaveBeenCalled();
    } finally { proof.mockRestore(); }
  });

  it.each(["link", "replace"] as const)("uses the existing web token for %s and discards the phone session", async intent => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    const phoneNumber = "+16505550101";
    const current = {
      uid: "web-user",
      phoneNumber: intent === "replace" ? "+16505550100" : null as string | null,
      getIdToken: vi.fn().mockResolvedValue("existing-email-session"),
      reload: vi.fn(async () => { current.phoneNumber = phoneNumber; }),
    };
    mockAuth.currentUser = current as any;
    const exchange = vi.fn().mockResolvedValue(Response.json({
      localId: current.uid, phoneNumber, isNewUser: false,
      idToken: "unadopted-phone-id-token", refreshToken: "unadopted-phone-refresh-token",
    }));
    vi.stubGlobal("fetch", exchange);
    const params = { expectedUserId: current.uid, phoneNumber, verificationCode: "123456", verificationId: "link-verification-id" };
    const verified = intent === "replace"
      ? await AuthService.confirmPhoneReplacementVerification(params)
      : await AuthService.confirmPhoneLinkVerification(params);
    const [url, request] = exchange.mock.calls[0];
    expect(String(url)).toBe("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPhoneNumber?key=demo-key");
    expect(JSON.parse(request.body)).toEqual({
      idToken: "existing-email-session", code: "123456", sessionInfo: "link-verification-id",
    });
    expect(verified).toBe(current);
    expect(current.reload).toHaveBeenCalledOnce();
    await expect(verified.getIdToken()).resolves.toBe("existing-email-session");
    expect(signInWithCredential).not.toHaveBeenCalled();
  });

  it("rejects a successful phone response that identifies another Firebase UID", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    const current = { uid: "web-user", phoneNumber: null, getIdToken: vi.fn().mockResolvedValue("email-session"), reload: vi.fn() };
    mockAuth.currentUser = current as any;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ localId: "other-user", phoneNumber: "+16505550101" })));
    await expect(AuthService.confirmPhoneLinkVerification({
      verificationCode: "123456", verificationId: "link-verification-id",
      expectedUserId: current.uid, phoneNumber: "+16505550101",
    })).rejects.toMatchObject({ code: "phone_verification_failed" });
    expect(current.reload).not.toHaveBeenCalled();
    expect(signInWithCredential).not.toHaveBeenCalled();
  });

  it("retains fresh conflict proof without replaying the SMS or replacing the primary session", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    const current = { uid: "web-user", phoneNumber: "+16505550100", getIdToken: vi.fn().mockResolvedValue("email-session") };
    const phoneNumber = "+16505550101";
    mockAuth.currentUser = current as any;
    mockPhoneAuthCredential.fromJSON.mockReturnValue("temporary-phone-credential");
    mockSignInWithCredential.mockResolvedValue({ user: { phoneNumber, getIdToken: vi.fn().mockResolvedValue("fresh-phone-proof") } });
    const exchange = vi.fn().mockResolvedValue(Response.json({ temporaryProof: "verified-provider-proof", phoneNumber }));
    vi.stubGlobal("fetch", exchange);
    const onConflictProof = vi.fn();
    await expect(AuthService.confirmPhoneReplacementVerification({
      verificationCode: "123456", verificationId: "replacement-verification-id",
      expectedUserId: current.uid, phoneNumber, onConflictProof,
    })).rejects.toMatchObject({ code: "credential-already-in-use" });
    expect(exchange).toHaveBeenCalledOnce();
    expect(mockPhoneAuthCredential.fromJSON).toHaveBeenCalledExactlyOnceWith({ temporaryProof: "verified-provider-proof", phoneNumber });
    expect(mockPhoneAuthProvider.credential).not.toHaveBeenCalled();
    expect(mockSignInWithCredential).toHaveBeenCalledExactlyOnceWith(mockPhoneClaimAuth, "temporary-phone-credential");
    expect(onConflictProof).toHaveBeenCalledExactlyOnceWith("fresh-phone-proof");
    expect(mockFirebaseSignOut).toHaveBeenCalledWith(mockPhoneClaimAuth);
    expect(mockAuth.currentUser).toBe(current);
    expect(current.phoneNumber).toBe("+16505550100");
  });

  it("rejects a successful phone response that identifies another Firebase UID", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    const current = { uid: "web-user", phoneNumber: null, getIdToken: vi.fn().mockResolvedValue("email-session"), reload: vi.fn() };
    mockAuth.currentUser = current as any;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ localId: "other-user", phoneNumber: "+16505550101" })));
    await expect(AuthService.confirmPhoneLinkVerification({
      verificationCode: "123456", verificationId: "link-verification-id",
      expectedUserId: current.uid, phoneNumber: "+16505550101",
    })).rejects.toMatchObject({ code: "phone_verification_failed" });
    expect(current.reload).not.toHaveBeenCalled();
    expect(signInWithCredential).not.toHaveBeenCalled();
  });

  it("mints a web phone claim in the selected Auth project without linking the primary user", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    mockAuth.app.options = { projectId: "isolated-auth", apiKey: "isolated-auth-key" };
    mockInitializeApp.mockReturnValue({ name: "hushh-phone-claim", options: mockAuth.app.options });
    const getIdToken = vi.fn().mockResolvedValue("phone-claim-id-token");
    vi.mocked(PhoneAuthProvider.credential).mockReturnValue(
      "phone-credential" as any,
    );
    vi.mocked(signInWithCredential).mockResolvedValue({
      user: {
        getIdToken,
      },
    } as any);

    const claimToken = await AuthService.getPhoneClaimIdToken({
      verificationCode: "123456",
      verificationId: "claim-verification-id",
    });

    expect(PhoneAuthProvider.credential).toHaveBeenCalledWith(
      "claim-verification-id",
      "123456",
    );
    expect(mockInitializeApp).toHaveBeenCalledWith(mockAuth.app.options, "hushh-phone-claim");
    expect(setPersistence).toHaveBeenCalledWith(
      mockPhoneClaimAuth,
      "in-memory-persistence",
    );
    expect(signInWithCredential).toHaveBeenCalledWith(
      mockPhoneClaimAuth,
      "phone-credential",
    );
    expect(linkWithCredential).not.toHaveBeenCalled();
    expect(getIdToken).toHaveBeenCalledWith(true);
    expect(firebaseSignOut).toHaveBeenCalledWith(mockPhoneClaimAuth);
    expect(claimToken).toBe("phone-claim-id-token");
  });

  it("refuses a cached phone-proof app from another Auth project before sign-in", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    mockAuth.app.options = { projectId: "isolated-auth", apiKey: "isolated-auth-key" };
    mockGetApps.mockReturnValue([{ ...mockFirebaseApp, name: "hushh-phone-claim" }]);
    await expect(AuthService.getPhoneClaimIdToken({
      verificationCode: "123456", verificationId: "claim-verification-id",
    })).rejects.toThrow(/sign-in service changed/);
    expect(mockSignInWithCredential).not.toHaveBeenCalled();
    expect(mockInitializeApp).not.toHaveBeenCalled();
  });

  it("blocks replacing with a phone number already linked to the current user", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    mockAuth.currentUser = {
      uid: "web-user",
      phoneNumber: "+16505550101",
    } as any;

    await expect(
      AuthService.startPhoneReplacementVerification("+16505550101", {
        recaptchaVerifier: {} as any,
      }),
    ).rejects.toMatchObject({
      message: "This phone number is already linked to your account.",
      code: "phone-already-linked-to-current-user",
    });
  });

  it.each([
    ["SESSION_EXPIRED", "code-expired", "This verification code has expired. Please request a new code."],
    ["INVALID_CODE", "invalid-verification-code", "That verification code is incorrect. Please check the code and try again."],
  ])("normalizes Identity Platform %s into stable, user-facing copy", async (error, code, message) => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    mockAuth.currentUser = { uid: "web-user", phoneNumber: null, getIdToken: vi.fn().mockResolvedValue("email-session") };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: { message: error } }, { status: 400 })));
    await expect(AuthService.confirmPhoneLinkVerification({
      verificationCode: "000000", verificationId: "link-verification-id",
      expectedUserId: "web-user", phoneNumber: "+16505550101",
    })).rejects.toMatchObject({ code, message });
  });

  it("normalizes a raw Firebase error out of getPhoneClaimIdToken instead of leaking it to the UI", async () => {
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    vi.mocked(PhoneAuthProvider.credential).mockReturnValue(
      "phone-credential" as any,
    );
    vi.mocked(signInWithCredential).mockRejectedValue({
      code: "auth/code-expired",
      message: "Firebase: Error (auth/code-expired).",
    });

    await expect(
      AuthService.getPhoneClaimIdToken({
        verificationCode: "123456",
        verificationId: "claim-verification-id",
      }),
    ).rejects.toMatchObject({
      code: "code-expired",
      message: "This verification code has expired. Please request a new code.",
    });
    // Cleanup must still run even though the sign-in itself failed.
    expect(firebaseSignOut).toHaveBeenCalledWith(mockPhoneClaimAuth);
  });

  it("recognizes UAT phone test verification ids without treating them as local dev ids", () => {
    expect(
      AuthService.isUatPhoneTestVerificationId("uat-test-phone:abc123"),
    ).toBe(true);
    expect(
      AuthService.isUatPhoneTestVerificationId(
        "local-dev-phone:%2B16505550101",
      ),
    ).toBe(false);
    expect(
      AuthService.isLocalDevPhoneVerificationId("uat-test-phone:abc123"),
    ).toBe(false);
  });
});

describe("AuthService native Google provider parity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    mockCapacitor.isNativePlatform.mockReturnValue(true);
    mockAuth.currentUser = null;
  });

  it("uses the app-owned activity-result contract on Android", async () => {
    mockCapacitor.getPlatform.mockReturnValue("android");
    vi.mocked(HushhAuth.signIn).mockResolvedValue({
      idToken: createIdToken(3_600),
      accessToken: "google-provider-token",
      user: {
        id: "android-user",
        email: "android@example.com",
        displayName: "Android User",
        photoUrl: "",
      },
    });

    const result = await AuthService.signInWithGoogle();

    expect(HushhAuth.signIn).toHaveBeenCalledTimes(1);
    expect(FirebaseAuthentication.signInWithGoogle).not.toHaveBeenCalled();
    expect(result.user.uid).toBe("android-user");
    expect(result.idToken).toBeTruthy();
    // The JS SDK takes the Google token, never the Firebase one beside it.
    expect(GoogleAuthProvider.credential).toHaveBeenCalledWith("google-provider-token", null);
  });

  it("uses native sign-in metadata for Apple recovery even when JS holds a linked Google session", async () => {
    mockAuth.currentUser = { uid: "owner", getIdTokenResult: vi.fn().mockResolvedValue({ signInProvider: "google.com" }) };
    const metadata: import("@capacitor-firebase/authentication").GetIdTokenResultResult = {
      authTime: 0, expirationTime: 3600, issuedAtTime: 0, signInProvider: "apple.com",
      signInSecondFactor: null, claims: { sub: "owner" },
    };
    mockFirebaseAuthentication.getIdTokenResult.mockResolvedValue(metadata);
    await expect(AuthService.initialContactsSignInProvider({ uid: "owner" } as any, () => true)).resolves.toBe("apple.com");
    expect(mockAuth.currentUser.getIdTokenResult).not.toHaveBeenCalled();
  });

  it("rejects native source metadata for a replacement owner", async () => {
    mockFirebaseAuthentication.getIdTokenResult.mockResolvedValue({ claims: { sub: "other" }, signInProvider: "apple.com" });
    await expect(AuthService.initialContactsSignInProvider({ uid: "owner" } as any, () => true)).rejects.toThrow("session_changed");
  });

  it.each(["ios", "android"])("keeps public %s signup outside unverified Contacts authorization", async (platform) => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    mockCapacitor.getPlatform.mockReturnValue(platform);
    const idToken = createIdToken(3600, "new-owner");
    mockAuth.currentUser = { uid: "new-owner", getIdToken: vi.fn().mockResolvedValue(idToken) };
    mockHushhAuth.signIn.mockResolvedValue({ user: { id: "new-owner" }, idToken, isNewUser: true });
    mockFirebaseAuthentication.signInWithGoogle.mockResolvedValue({
      user: { uid: "new-owner" }, additionalUserInfo: { isNewUser: true }, credential: { idToken },
    });
    mockFirebaseAuthentication.getIdToken.mockResolvedValue({ token: idToken });
    const result = await AuthService.signInWithGoogle({ purpose: "initial_contacts" });
    expect(result.isNewUser).toBe(true);
    expect(result.contactsGrant).toBeUndefined();
    expect(mockHushhAuth.authorizeGoogleContacts).not.toHaveBeenCalled();
    if (platform === "ios") expect(mockFirebaseAuthentication.signInWithGoogle).toHaveBeenCalledWith();
  });

  it("ends the Android loading toast on success", async () => {
    const { toast } = await import("sonner");
    mockCapacitor.getPlatform.mockReturnValue("android");
    vi.mocked(HushhAuth.signIn).mockResolvedValue({
      idToken: createIdToken(3_600),
      accessToken: "google-provider-token",
      user: { id: "android-user", email: "", displayName: "", photoUrl: "" },
    });

    await AuthService.signInWithGoogle();

    expect(toast.loading).toHaveBeenCalledWith("Signing in with Google...");
    expect(toast.dismiss).toHaveBeenCalledWith("toast-id");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("recognizes the iOS Google SDK cancellation and preserves provider failures", async () => {
    const { toast } = await import("sonner");
    mockCapacitor.getPlatform.mockReturnValue("ios");
    mockFirebaseAuthentication.signInWithGoogle.mockRejectedValueOnce(
      new Error("The user canceled the sign-in flow."),
    );

    await expect(AuthService.signInWithGoogle()).rejects.toMatchObject({ code: "auth/user-cancelled" });
    expect(toast.dismiss).toHaveBeenCalledWith("toast-id");
    expect(toast.error).not.toHaveBeenCalled();

    const failure = new Error("Network connection lost");
    mockFirebaseAuthentication.signInWithGoogle.mockRejectedValueOnce(failure);
    await expect(AuthService.signInWithGoogle()).rejects.toBe(failure);
    expect(toast.error).toHaveBeenCalled();
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
  });

  it("dismisses the Android loading toast silently when the user cancels", async () => {
    const { toast } = await import("sonner");
    mockCapacitor.getPlatform.mockReturnValue("android");
    vi.mocked(HushhAuth.signIn).mockRejectedValue(
      Object.assign(new Error("User cancelled sign-in"), {
        code: "USER_CANCELLED",
      }),
    );

    await expect(AuthService.signInWithGoogle()).rejects.toMatchObject({
      code: "auth/user-cancelled",
    });
    expect(toast.dismiss).toHaveBeenCalledWith("toast-id");
    expect(toast.error).not.toHaveBeenCalled();
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
  });

  it.each([
    [
      "auth/network-request-failed",
      "Network error. Check your connection and try again.",
    ],
    [
      "auth/google-sign-in-failed",
      "Firebase sign-in failed: provider rejected the credential",
    ],
  ])(
    "replaces the Android loading toast with a useful %s error",
    async (code, message) => {
      const { toast } = await import("sonner");
      mockCapacitor.getPlatform.mockReturnValue("android");
      vi.mocked(HushhAuth.signIn).mockRejectedValue(
        Object.assign(
          new Error(
            code === "auth/network-request-failed"
              ? "Network error. Check your connection and try again."
              : "Firebase sign-in failed: provider rejected the credential",
          ),
          { code },
        ),
      );

      await expect(AuthService.signInWithGoogle()).rejects.toMatchObject({
        code,
        message,
      });
      expect(toast.error).toHaveBeenCalledWith(message, { id: "toast-id" });
      expect(mockSignInWithPopup).not.toHaveBeenCalled();
    },
  );

  it("never leaves 'Signing in with Google...' up when the bridge never answers", async () => {
    const { toast } = await import("sonner");
    vi.useFakeTimers();
    try {
      mockCapacitor.getPlatform.mockReturnValue("android");
      vi.mocked(HushhAuth.signIn).mockImplementation(
        () => new Promise(() => undefined),
      );

      const result = AuthService.signInWithGoogle();
      const rejected = expect(result).rejects.toMatchObject({
        code: "auth/timeout",
        message: "Google sign-in is taking too long. Check your connection and try again.",
      });
      await vi.advanceTimersByTimeAsync(
        AuthService.ANDROID_GOOGLE_SIGN_IN_TIMEOUT_MS,
      );
      await rejected;

      expect(toast.error).toHaveBeenCalledWith(
        "Google sign-in is taking too long. Check your connection and try again.",
        { id: "toast-id" },
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the FirebaseAuthentication provider contract on iOS", async () => {
    mockCapacitor.getPlatform.mockReturnValue("ios");
    const nativeUser = {
      uid: "ios-user",
      email: "ios@example.com",
      displayName: "iOS User",
      photoUrl: "",
    };
    vi.mocked(FirebaseAuthentication.signInWithGoogle).mockResolvedValue({
      user: nativeUser,
      credential: {
        idToken: "google-id-token",
        accessToken: "google-access-token",
      },
    } as any);
    vi.mocked(FirebaseAuthentication.getIdToken).mockResolvedValue({
      token: createIdToken(3_600),
    });

    await AuthService.signInWithGoogle();

    expect(FirebaseAuthentication.signInWithGoogle).toHaveBeenCalledTimes(1);
    expect(HushhAuth.signIn).not.toHaveBeenCalled();
  });
});

describe("AuthService web provider popup continuity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    vi.stubEnv("NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID", "firebase-client.apps.googleusercontent.com");
    mockCapacitor.isNativePlatform.mockReturnValue(false);
    signupToken.mockReset();
  });

  it("uses the Microsoft provider and preserves the returned Firebase identity", async () => {
    const user = { uid: "existing-owner", getIdToken: vi.fn().mockResolvedValue("identity-token") };
    mockSignInWithPopup.mockResolvedValue({ user });
    await expect(AuthService.signInWithMicrosoft()).resolves.toEqual({ user, idToken: "identity-token" });
    expect(mockSignInWithPopup).toHaveBeenCalledWith(mockAuth, expect.objectContaining({ providerId: "microsoft.com" }));
    mockCapacitor.isNativePlatform.mockReturnValue(true);
    await expect(AuthService.signInWithMicrosoft()).rejects.toThrow("web app");
    expect(mockSignInWithPopup).toHaveBeenCalledTimes(1);
  });

  it.each(["", "firebase-client.apps.googleusercontent.com"])("keeps the SDK contract for callers without an explicit sign-in purpose (%s)", async (clientId) => {
    vi.stubEnv("NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID", clientId);
    const user = {
      uid: "google-web-user",
      getIdToken: vi.fn().mockResolvedValue("google-id-token"),
    };
    mockGoogleCredentialFromResult.mockReturnValue({
      accessToken: "google-access-token",
    });
    mockSignInWithPopup.mockResolvedValue({ user });

    await expect(AuthService.signInWithGoogle()).resolves.toEqual({
      user,
      idToken: "google-id-token",
      accessToken: "google-access-token",
    });

    expect(mockGoogleSetCustomParameters).toHaveBeenCalledWith({
      prompt: "select_account",
    });
    expect(mockSignInWithPopup).toHaveBeenCalledTimes(1);
    expect(mockOAuthAddScope).not.toHaveBeenCalled();
  });

  it("keeps public Google signup successful without requesting the unverified Contacts scope", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    const user = { uid: "signup", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
    signupToken.mockResolvedValue({ accessToken: "authentication-token", contactsGranted: false });
    mockSignInWithCredential.mockResolvedValue({ user, additionalUserInfo: { isNewUser: true } });
    const result = await AuthService.signInWithGoogle({ purpose: "initial_contacts" });
    expect(result.isNewUser).toBe(true);
    expect(result.contactsGrant).toBeUndefined();
    expect(mockOAuthAddScope).not.toHaveBeenCalled();
    expect(signupToken).toHaveBeenCalledWith({ includeContacts: false, signal: undefined });
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
  });

  it("preserves an existing user's Firebase identity and phone without requesting Contacts", async () => {
    const user = { uid: "existing-owner", phoneNumber: "+14155550123", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
    signupToken.mockResolvedValue({ accessToken: "identity-only-token", contactsGranted: false });
    mockSignInWithCredential.mockResolvedValue({ user, additionalUserInfo: { isNewUser: false } });
    const settling = vi.fn();
    const result = await AuthService.signInWithGoogle({ purpose: "authentication", onCredentialExchange: settling });
    expect(signupToken).toHaveBeenCalledWith({ includeContacts: false, signal: undefined });
    expect(result.user).toBe(user);
    expect(result.user.phoneNumber).toBe("+14155550123");
    expect(result.isNewUser).toBe(false);
    expect(result.contactsGrant).toBeUndefined();
    expect(settling).toHaveBeenCalledExactlyOnceWith();
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
  });

  it.each([true, false])("never adds the Contacts scope to sign-in, even when asked (%s)", async (includeContacts) => {
    vi.stubEnv("NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID", "");
    const user = { uid: "signup", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
    mockSignInWithPopup.mockResolvedValue({ user, additionalUserInfo: { isNewUser: true } });
    mockGoogleCredentialFromResult.mockReturnValue({ accessToken: "legacy-token" });
    const result = await AuthService.signInWithGoogle({ purpose: "initial_contacts", includeContacts });
    expect(mockSignInWithPopup).toHaveBeenCalledTimes(1);
    expect(signupToken).not.toHaveBeenCalled();
    expect(mockOAuthAddScope).not.toHaveBeenCalled();
    expect(result.contactsGrant).toBeUndefined();
    expect(result.isNewUser).toBe(true);
  });

  it.each([true, false])("exchanges the signup token directly and preserves Firebase newness (%s)", async (isNewUser) => {
    const user = { uid: "signup", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
    signupToken.mockResolvedValue({ accessToken: "ephemeral-contacts-token", contactsGranted: true });
    const credential = { providerId: "google.com" };
    vi.mocked(GoogleAuthProvider.credential).mockReturnValue(credential as any);
    mockSignInWithCredential.mockResolvedValue({ user, additionalUserInfo: { isNewUser } });
    const settling = vi.fn();
    const result = await AuthService.signInWithGoogle({ purpose: "initial_contacts", onCredentialExchange: settling });
    expect(GoogleAuthProvider.credential).toHaveBeenCalledWith(null, "ephemeral-contacts-token");
    expect(mockSignInWithCredential).toHaveBeenCalledExactlyOnceWith(mockAuth, credential);
    expect(settling).toHaveBeenCalledExactlyOnceWith();
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
    expect(result.isNewUser).toBe(isNewUser);
    expect(result.contactsGrant).toEqual({ accessToken: "ephemeral-contacts-token", authority: "firebase-signup" });
  });

  it("completes authentication when Contacts is declined or disabled", async () => {
    const user = { uid: "signup", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
    signupToken.mockResolvedValue({ accessToken: "authentication-token", contactsGranted: false });
    mockSignInWithCredential.mockResolvedValue({ user, additionalUserInfo: { isNewUser: true } });
    const result = await AuthService.signInWithGoogle({ purpose: "initial_contacts", includeContacts: false });
    expect(signupToken).toHaveBeenCalledWith({ includeContacts: false, signal: undefined });
    expect(result.user).toBe(user);
    expect(result.contactsGrant).toBeUndefined();
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
  });

  it.each(["authentication", "initial_contacts"] as const)("does not exchange a token from a replaced %s attempt", async (purpose) => {
    const controller = new AbortController();
    let finish!: (grant: { accessToken: string; contactsGranted: boolean }) => void;
    signupToken.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const pending = AuthService.signInWithGoogle({ purpose, signal: controller.signal });
    controller.abort();
    finish({ accessToken: "stale-token", contactsGranted: true });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(mockSignInWithCredential).not.toHaveBeenCalled();
  });

  it("does not publish a Contacts grant when Firebase rejects the credential", async () => {
    signupToken.mockResolvedValue({ accessToken: "ephemeral-token", contactsGranted: true });
    mockSignInWithCredential.mockRejectedValueOnce({ code: "auth/invalid-credential" });
    await expect(AuthService.signInWithGoogle({ purpose: "initial_contacts" })).rejects.toMatchObject({ code: "auth/invalid-credential" });
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
  });

  it.each(["credential", "id-token"] as const)("preserves committed signup settlement after cancellation during %s", async (stage) => {
    const controller = new AbortController();
    let finish!: () => void;
    const deferred = new Promise<void>((resolve) => { finish = resolve; });
    const user = { uid: "committed-owner", getIdToken: vi.fn(async () => {
      if (stage === "id-token") await deferred;
      return "firebase-token";
    }) };
    signupToken.mockResolvedValue({ accessToken: "ephemeral-token", contactsGranted: true });
    mockSignInWithCredential.mockImplementationOnce(async () => {
      if (stage === "credential") await deferred;
      return { user, additionalUserInfo: { isNewUser: true } };
    });
    const pending = AuthService.signInWithGoogle({ purpose: "initial_contacts", signal: controller.signal });
    await vi.waitFor(() => expect(stage === "credential" ? mockSignInWithCredential : user.getIdToken).toHaveBeenCalled());
    controller.abort();
    finish();
    await expect(pending).resolves.toMatchObject({
      user, idToken: "firebase-token", isNewUser: true,
      contactsGrant: { accessToken: "ephemeral-token", authority: "firebase-signup" },
    });
  });

  it("uses Firebase popup authentication for Apple on web", async () => {
    const user = {
      uid: "apple-web-user",
      getIdToken: vi.fn().mockResolvedValue("apple-id-token"),
    };
    mockSignInWithPopup.mockResolvedValue({ user });

    await expect(AuthService.signInWithApple()).resolves.toEqual({
      user,
      idToken: "apple-id-token",
    });

    expect(mockOAuthAddScope).toHaveBeenNthCalledWith(1, "email");
    expect(mockOAuthAddScope).toHaveBeenNthCalledWith(2, "name");
    expect(mockSignInWithPopup).toHaveBeenCalledTimes(1);
  });
});

describe("AuthService native Apple continuity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCapacitor.isNativePlatform.mockReturnValue(true);
    mockAuth.currentUser = null;
  });

  it("does not pair a stale Firebase JS user with a new native Apple token", async () => {
    const staleJsUser = { uid: "stale-js-user" };
    mockAuth.currentUser = staleJsUser;
    vi.mocked(HushhAuth.signInWithApple).mockResolvedValue({
      user: {
        uid: "native-apple-user",
        email: "apple@example.com",
        displayName: "Apple User",
      },
      idToken: createIdToken(60 * 60),
      accessToken: "native-access-token",
    } as any);

    const result = await AuthService.signInWithApple();

    expect(result.user.uid).toBe("native-apple-user");
    expect(result.user).not.toBe(staleJsUser);
  });
});


describe("document request identity", () => {
  beforeEach(() => { vi.clearAllMocks(); mockCapacitor.isNativePlatform.mockReturnValue(false); });
  it("silently refreshes an existing session without Google reauthentication", async () => {
    const user = { uid: "b", getIdToken: vi.fn().mockResolvedValue("session") };
    mockAuth.currentUser = user;
    expect(await AuthService.documentRequestIdentityToken("b", () => true)).toBe("session");
    expect(user.getIdToken).toHaveBeenCalledWith(true);
    expect(mockReauthenticateWithPopup).not.toHaveBeenCalled();
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
  });
  it("links Google to the captured account without replacing it", async () => {
    const user = { uid: "b", getIdToken: vi.fn().mockResolvedValue("linked") };
    mockAuth.currentUser = user;
    mockLinkWithPopup.mockResolvedValue({ user });
    expect(await AuthService.linkGoogleIdentity("b", () => true)).toBe("linked");
    expect(mockLinkWithPopup).toHaveBeenCalledWith(user, expect.anything());
    expect(mockOAuthAddScope).not.toHaveBeenCalled();
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
  });
  it("rejects an account switch while refreshing", async () => {
    mockAuth.currentUser = { uid: "b", getIdToken: vi.fn().mockImplementation(async () => {
      mockAuth.currentUser = { uid: "other" }; return "late";
    }) };
    await expect(AuthService.documentRequestIdentityToken("b", () => true)).rejects.toThrow("session_changed");
  });
  it("never merges accounts when Google is already linked elsewhere", async () => {
    mockAuth.currentUser = { uid: "b" };
    mockLinkWithPopup.mockRejectedValue({ code: "auth/credential-already-in-use" });
    await expect(AuthService.linkGoogleIdentity("b", () => true)).rejects.toThrow("identity_already_linked");
    expect(mockSignInWithPopup).not.toHaveBeenCalled();
  });

  it("maps Firebase and test-transport phone verification failures to clear guidance instead of generic fallback", () => {
    const fallback = "Couldn't send the verification code. Please try again.";
    expect(resolvePhoneFailureMessage({ code: "auth/captcha-check-failed" }, fallback)).toContain(
      "Browser security verification could not complete",
    );
    expect(resolvePhoneFailureMessage({ code: "auth/invalid-app-credential" }, fallback)).toContain(
      "Browser security verification could not complete",
    );
    expect(resolvePhoneFailureMessage({ code: "auth/unauthorized-domain" }, fallback)).toContain(
      "Browser security verification could not complete",
    );
    expect(resolvePhoneFailureMessage({ code: "auth/quota-exceeded" }, fallback)).toContain(
      "SMS verification has reached its temporary limit",
    );
    expect(resolvePhoneFailureMessage({ code: "network-request-failed" }, fallback)).toContain(
      "Check your connection",
    );
    expect(resolvePhoneFailureMessage({}, fallback, "PHONE_TEST_START_UNAVAILABLE")).toContain(
      "temporarily unavailable",
    );
    expect(resolvePhoneFailureMessage({ code: "phone-already-linked-to-current-user" }, fallback)).toBe(
      "This phone number is already linked to your account.",
    );
  });
});
