"use client";

import { VAULT_CREATE_TITLE, VAULT_UNLOCK_TITLE } from "@/lib/vault/vault-copy";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { useNativeWorkspaceEvent } from "@/lib/capacitor/use-native-workspace-handoff";

import {
  type FormEvent,
  useState,
  useEffect,
  useCallback,
  useRef,
  useLayoutEffect,
  useMemo,
  lazy,
  Suspense,
} from "react";
import { snapshotValidatedAuthSessionPrincipal, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { Capacitor } from "@capacitor/core";
import { Button, Card } from "@hushh/morphy/ui/morphy";
import {
  ChevronDown,
  Lock,
  Loader2,
  AlertCircle,
  Key,
  AccentedKeyIcon,
  Check,
  Copy,
  Download,
  ArrowRight,
  Fingerprint,
  type LucideIcon,
} from "@/components/icons";
import { cn } from "@/lib/utils";
import {
  VaultAuthSessionNotReadyError,
  VaultService,
} from "@/lib/services/vault-service";
import { isRetryableVaultReadError, VAULT_READ_RETRY_DELAYS_MS } from "@/lib/vault/vault-read-recovery";
import { isWebAuthnCancellationError } from "@/components/vault/vault-webauthn-cancellation";
import { downloadTextFile } from "@/lib/utils/native-download";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Switch } from "@/components/ui/switch";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";
import { User } from "firebase/auth";

import { useVault } from "@/lib/vault/vault-context";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { Icon } from "@hushh/morphy/ui";
import {
  ProfilePanePreviewIcon,
  ProfilePanePreviewOffIcon,
} from "@/components/profile/profile-pane-icons";
import { EmailIdentityMark } from "@/components/app-ui/email-identity-mark";
import { useHostname } from "@/lib/hooks/use-hostname";
import type { GeneratedVaultKeyMode } from "@/lib/services/vault-bootstrap-service";
import { VaultBootstrapService } from "@/lib/services/vault-bootstrap-service";
import { VaultMethodService, type VaultMethod } from "@/lib/services/vault-method-service";
import { VaultMethodPromptLocalService } from "@/lib/services/vault-method-prompt-local-service";
import {
  isQuickUnlockTrustRequired,
  VaultQuickUnlockTrustLocalService,
} from "@/lib/services/vault-quick-unlock-trust-local-service";
import { resolvePasskeyRpId } from "@/lib/vault/passkey-rp";
import { checkPrfSupport } from "@/lib/vault/prf-auth";
import { copyToClipboard } from "@/lib/utils/clipboard";
import { NativeVaultGate, type NativeVaultGateFields } from "@/components/vault/native-vault-gate";
import type { NativeVaultGateAction, NativeVaultGateEdit } from "@/lib/capacitor/native-vault-gate";
import { trackEvent } from "@/lib/observability/client";
import {
  toInvestorLoading,
  toInvestorMessage,
  toInvestorVaultUnlockError,
} from "@/lib/copy/investor-language";
import {
  getNativeTestConfig,
  getNativeUiTestVaultPassphrase,
  isNativeUiTestSession,
  preferPassphraseUnlockForAutomation,
  shouldSkipGeneratedVaultUnlockForAutomation,
  useNativeTestConfig,
} from "@/lib/testing/native-test";

type VaultStep =
  | "checking"
  | "setup_required"
  | "create"
  | "unlock"
  | "recovery"
  | "method";
type VaultMode = "passphrase" | GeneratedVaultKeyMode;
const LostVaultDeletePanel = lazy(() =>
  import("@/components/vault/lost-vault-delete-panel").then((module) => ({
    default: module.LostVaultDeletePanel,
  })),
);
type VaultUnlockAttempt = { controller: AbortController; userId: string; requestId: string; generatedMode?: GeneratedVaultKeyMode };

interface VaultFlowProps {
  user: User;
  onSuccess: (meta?: { mode: VaultMode }) => void;
  // Callback to inform parent about current step (e.g. to hide headers)
  onStepChange?: (step: VaultStep) => void;
  /**
   * The generated recovery key is a one-time disclosure. Its owner dialog must
   * not dismiss until the user explicitly confirms that they saved it.
   */
  onRecoveryKeyDisclosureChange?: (active: boolean) => void;
  /** Prevent setup navigation while a newly created vault is being persisted. */
  onCreateBusyChange?: (busy: boolean) => void;
  /** Setup-only visual layout; vault creation and recovery remain unchanged. */
  setupPresentation?: boolean;
  /** Inline step presentation inside the 4-step onboarding card; avoids dialog scroll clamping. */
  inlinePresentation?: boolean;
  enableGeneratedDefault?: boolean;
  /** Hard gates own the automatic passkey ceremony when surfaces overlap. */
  isHardGate?: boolean;
  /**
   * Setup routes may open an existing vault but must never create one before
   * the root "Finish setup" boundary. The post-setup invitation keeps the
   * canonical creation path.
   */
  allowVaultCreation?: boolean;
  /**
   * When provided, renders a subtle "Sign out" escape on the unlock / recovery
   * steps. Passed only by the HARD vault gate (VaultLockGuard) so a user who
   * forgot their vault password is not trapped with no way out of the app.
   */
  onSignOut?: () => void | Promise<void>;
}

const VAULT_ALTERNATIVE_BUTTON_CLASS =
  "min-h-11 h-auto whitespace-normal rounded-full border border-[color:var(--app-accent-border)] px-3 py-2 text-one-action font-medium !bg-[color:var(--app-accent-tint)] !text-[color:var(--app-accent-deep)] hover:!bg-[color:var(--app-accent-surface-strong)]";
const VAULT_ESCAPE_LINK_CLASS =
  "inline-flex min-h-11 h-auto items-center whitespace-normal rounded-none px-0 py-2 text-left text-one-action font-semibold !text-[color:var(--app-accent-deep)] underline-offset-2 hover:underline focus-visible:rounded-[var(--app-radius-sm)]";
const VAULT_INPUT_SHELL_CLASS =
  "flex min-h-14 h-auto items-center gap-3 rounded-[var(--app-input-radius)] border-[1.5px] bg-black/[0.02] px-4 py-1 dark:bg-white/[0.04]";
const VAULT_INPUT_CONTROL_CLASS =
  "h-auto min-h-11 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 py-1 text-one-body text-foreground caret-[color:var(--app-accent)] outline-none shadow-none focus-visible:border-transparent focus-visible:ring-0 placeholder:text-foreground/35 [&::-ms-clear]:hidden [&::-ms-reveal]:hidden";
const VAULT_INPUT_VISIBILITY_CLASS =
  "inline-flex size-11 shrink-0 items-center justify-center text-foreground/50 transition-colors hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--app-accent)]";
const VAULT_FIELD_STACK_CLASS = "space-y-[var(--app-form-field-gap)]";

function isDuplicateWebAuthnError(value: unknown): boolean {
  const error = value as { name?: unknown; message?: unknown } | null;
  const name = typeof error?.name === "string" ? error.name : "";
  const message = typeof error?.message === "string" ? error.message : "";
  return (
    name === "WebAuthnCeremonyInProgressError" ||
    message.toLowerCase().includes("already in progress")
  );
}

const GENERATED_UNLOCK_CANCELLED_EVENT = "vault-generated-unlock-cancelled";

type GeneratedUnlockClaim = {
  owner: symbol;
  userId: string;
  mode: GeneratedVaultKeyMode;
};

type GeneratedUnlockAttemptSource = "automatic" | "user";

function isGeneratedVaultKeyMode(
  value: string,
): value is GeneratedVaultKeyMode {
  return (
    value === "generated_default_native_biometric" ||
    value === "generated_default_web_prf" ||
    value === "generated_default_native_passkey_prf"
  );
}

// A locked session can briefly have more than one mounted VaultFlow while a
// route gate takes ownership. The browser and the native Credential Manager
// must see one page-wide ceremony. A settled attempt must also outlive a UI
// handoff: browser focus can briefly unmount the flow for session verification,
// but that must not turn a cancellation or provider failure into permission to
// show another passkey prompt.
let activeGeneratedUnlockClaim: GeneratedUnlockClaim | null = null;
let cancelledGeneratedUnlock: Omit<GeneratedUnlockClaim, "owner"> | null = null;

function isGeneratedUnlockCancelled(
  userId: string,
  mode: GeneratedVaultKeyMode,
): boolean {
  return (
    cancelledGeneratedUnlock?.userId === userId &&
    cancelledGeneratedUnlock.mode === mode
  );
}

function clearGeneratedUnlockCancellation(
  userId: string,
  mode: GeneratedVaultKeyMode,
): void {
  if (isGeneratedUnlockCancelled(userId, mode)) {
    cancelledGeneratedUnlock = null;
  }
}

function claimGeneratedUnlock(
  owner: symbol,
  userId: string,
  mode: GeneratedVaultKeyMode,
  source: GeneratedUnlockAttemptSource,
): "claimed" | "busy" | "cancelled" {
  if (source === "automatic" && isGeneratedUnlockCancelled(userId, mode)) {
    return "cancelled";
  }
  if (source === "user") {
    clearGeneratedUnlockCancellation(userId, mode);
  }
  if (
    activeGeneratedUnlockClaim &&
    activeGeneratedUnlockClaim.owner !== owner
  ) {
    return "busy";
  }
  activeGeneratedUnlockClaim = { owner, userId, mode };
  return "claimed";
}

function markGeneratedUnlockCancelled(
  owner: symbol,
  userId: string,
  mode: GeneratedVaultKeyMode,
): void {
  if (activeGeneratedUnlockClaim?.owner !== owner) return;
  cancelledGeneratedUnlock = { userId, mode };
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(GENERATED_UNLOCK_CANCELLED_EVENT, {
        detail: { userId, mode },
      }),
    );
  }
}

function releaseGeneratedUnlock(owner: symbol): void {
  if (activeGeneratedUnlockClaim?.owner !== owner) return;
  activeGeneratedUnlockClaim = null;
}

function VaultFlowHeader({
  user,
  icon,
  title,
  description,
  identityFirst = false,
  setupPresentation = false,
}: {
  user: User;
  icon: LucideIcon;
  title: string;
  description: string;
  identityFirst?: boolean;
  setupPresentation?: boolean;
}) {
  // Presentation only: the current authenticated owner supplies the identity.
  // Email/provider presence never authorizes unlock or infers a vault method.
  const providerId = user.providerData?.[0]?.providerId;
  // Unlock names the account first, then asks for the password.
  const prompt = (
    <p className={cn("type-subhead text-muted-foreground", identityFirst ? "mt-3" : "mt-1")}>
      {description}
    </p>
  );
  return (
    <div data-vault-flow-header className="text-center">
      <div
        data-vault-flow-icon
        className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)]"
      >
        <Icon
          icon={icon}
          size={24}
          className="text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-deep)]"
        />
      </div>
      <div
        role="heading"
        aria-level={2}
        className={identityFirst
          ? "text-xl font-semibold leading-7 text-foreground"
          : "text-one-title font-semibold text-foreground"}
      >
        {title}
      </div>
      {identityFirst ? null : prompt}
      <div
        data-vault-account-identity
        className="mx-auto mt-3 flex max-w-[21rem] items-center justify-center gap-1 type-footnote text-muted-foreground"
      >
        <EmailIdentityMark email={user.email} providerId={providerId} size={setupPresentation ? 20 : 17} />
        <span className="min-w-0 break-all">
          {user.email || user.phoneNumber || user.displayName || "Signed-in account"}
        </span>
      </div>
      {identityFirst ? prompt : null}
    </div>
  );
}

export function VaultFlow(props: VaultFlowProps) {
  const owner = snapshotValidatedAuthSessionPrincipal();
  if (!owner || owner.firebaseUid !== props.user.uid) {
    return <p role="status">Verify your account before unlocking.</p>;
  }
  return <OwnerVaultFlow key={`${owner.userId}:${owner.generation}`} {...props} owner={owner} />;
}

function OwnerVaultFlow({
  user,
  owner,
  onSuccess,
  onStepChange,
  onRecoveryKeyDisclosureChange,
  onCreateBusyChange,
  setupPresentation = false,
  inlinePresentation = false,
  enableGeneratedDefault = false,
  isHardGate = false,
  allowVaultCreation = true,
  onSignOut,
}: VaultFlowProps & { owner: NonNullable<ReturnType<typeof snapshotValidatedAuthSessionPrincipal>> }) {
  const ownerId = owner.ownerId;
  const ownerBrowserGeneration = owner.generation;
  const [step, setStep] = useState<VaultStep>("checking");
  const [showLostVaultDeletion, setShowLostVaultDeletion] = useState(false);
  const [lastResortOpen, setLastResortOpen] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isRestoringSession, setIsRestoringSession] = useState(false);
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [passphrase, setPassphrase] = useState("");
  // The browser can show a saved password as dots while keeping its text from the page until the
  // person taps or types. This holds only that fact, so Unlock is available; the text is read on the tap.
  const [passwordAutofilled, setPasswordAutofilled] = useState(false);
  const unlockPasswordRef = useRef<HTMLInputElement | null>(null);
  const [passphraseComposing, setPassphraseComposing] = useState(false);
  const passphraseComposingRef = useRef(false);
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [confirmPassphraseComposing, setConfirmPassphraseComposing] = useState(false);
  const confirmPassphraseComposingRef = useRef(false);
  const suppressComposingSubmitRef = useRef(false);
  const composingSubmitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showConfirmPassphrase, setShowConfirmPassphrase] = useState(false);
  useEffect(() => () => {
    if (composingSubmitTimerRef.current !== null) clearTimeout(composingSubmitTimerRef.current);
  }, []);
  const [recoveryKey, setRecoveryKey] = useState<string>("");
  const [recoveryKeyInput, setRecoveryKeyInput] = useState("");
  const [nativeGateEditRevision, setNativeGateEditRevision] = useState(0);
  const [copied, setCopied] = useState(false);
  const [isUnlocking, setIsUnlocking] = useState(false);
  const [vaultMode, setVaultMode] = useState<VaultMode>("passphrase");
  const [availableGeneratedMethod, setAvailableGeneratedMethod] =
    useState<GeneratedVaultKeyMode | null>(null);
  const [unlockWithPassphraseFallback, setUnlockWithPassphraseFallback] =
    useState(() => shouldSkipGeneratedVaultUnlockForAutomation());
  const passkeyEscapePointerHandledAtRef = useRef(0);
  const [pendingUnlockKey, setPendingUnlockKey] = useState<string | null>(null);
  const pendingUnlockOwnerRef = useRef<string | null>(null);
  const biometricEnrollmentMissingRef = useRef(false);
  const [recommendedQuickMethod, setRecommendedQuickMethod] =
    useState<VaultMethod | null>(null);
  /**
   * The quick-unlock method this device can offer a brand-new vault, probed
   * while the passphrase is still being typed.
   *
   * Creating a vault used to be three screens -- passphrase, recovery key, then
   * a whole screen asking "Enable quicker unlock?" -- and the third one asked a
   * yes/no question the first screen had room for. Probing here is what lets
   * the offer sit next to the passphrase fields: it is a capability check
   * (`isUserVerifyingPlatformAuthenticatorAvailable` and its native
   * equivalents), not an authentication, so it shows no prompt of its own.
   */
  const [createQuickUnlockMethod, setCreateQuickUnlockMethod] =
    useState<VaultMethod | null>(null);
  /**
   * Whether the new vault should get quick unlock, chosen on the create screen.
   *
   * Starts on, because the screen it replaced made "Enable" the primary button
   * and "Not now" the quiet one -- the recommendation moves with the control.
   * Nothing is registered from this alone: the choice is applied on the next
   * deliberate tap, and the operating system's own passkey prompt is still the
   * gate. Passphrase and recovery-key unlock are both retained either way.
   */
  const [createWantsQuickUnlock, setCreateWantsQuickUnlock] = useState(true);
  // Decision about whether a usable platform authenticator exists for the web
  // passkey (PRF) path. It starts "unknown" and resolves asynchronously via
  // PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(). We use
  // a tri-state instead of a bare boolean so the auto-prompt can WAIT for the
  // determination rather than racing it: firing navigator.credentials.get()
  // before we know availability is exactly what strands the VS Code integrated
  // browser (or any browser without Touch ID / Windows Hello / a synced
  // passkey), because that call then hangs for its full 2 minute timeout while
  // the passphrase/recovery fallback buttons are disabled. Real biometric users
  // resolve to "available" quickly and keep the seamless auto-prompt.
  const [webPrfDecision, setWebPrfDecision] = useState<
    "unknown" | "available" | "unavailable"
  >("unknown");
  const autoGeneratedPromptedRef = useRef(false);
  const generatedUnlockAttemptRef = useRef(false);
  const generatedUnlockCancelledRef = useRef(false);
  const flowInstanceRef = useRef(Symbol("vault-flow"));
  const signOutRequestedRef = useRef(false);
  const attemptRef = useRef<VaultUnlockAttempt | null>(null);
  const currentUserIdRef = useRef(ownerId);
  currentUserIdRef.current = ownerId;
  const [biometricLabel, setBiometricLabel] = useState("Biometrics");

  const isCurrentAttempt = useCallback((attempt: VaultUnlockAttempt) =>
    isValidatedAuthSessionOwnerCurrent({ userId: ownerId, generation: ownerBrowserGeneration }) && attemptRef.current === attempt && !attempt.controller.signal.aborted &&
    attempt.userId === currentUserIdRef.current && !signOutRequestedRef.current, [ownerId, ownerBrowserGeneration]);

  const cancelAttempt = useCallback(() => {
    const attempt = attemptRef.current;
    attemptRef.current = null;
    if (attempt) {
      attempt.controller.abort();
      if (attempt.generatedMode) {
        markGeneratedUnlockCancelled(flowInstanceRef.current, attempt.userId, attempt.generatedMode);
      }
      void VaultBootstrapService.cancelAuthentication(attempt.requestId).catch(() => undefined);
    }
    generatedUnlockAttemptRef.current = false;
    releaseGeneratedUnlock(flowInstanceRef.current);
  }, []);

  const beginAttempt = useCallback((): VaultUnlockAttempt | null => {
    if (!isValidatedAuthSessionOwnerCurrent({ userId: ownerId, generation: ownerBrowserGeneration }) || attemptRef.current || signOutRequestedRef.current) return null;
    const attempt = { controller: new AbortController(), userId: ownerId, requestId: crypto.randomUUID() };
    attemptRef.current = attempt;
    return attempt;
  }, [ownerId, ownerBrowserGeneration]);

  const finishAttempt = useCallback((attempt: VaultUnlockAttempt) => {
    if (!isCurrentAttempt(attempt)) return;
    attemptRef.current = null;
    setIsUnlocking(false);
  }, [isCurrentAttempt]);

  const switchUnlockMethod = useCallback(() => {
    cancelAttempt();
    generatedUnlockAttemptRef.current = false;
    releaseGeneratedUnlock(flowInstanceRef.current);
    passphraseComposingRef.current = false;
    setPassphraseComposing(false);
    autoGeneratedPromptedRef.current = true;
    generatedUnlockCancelledRef.current = true;
    setIsUnlocking(false);
    setError(null);
  }, [cancelAttempt]);

  useEffect(() => {
    signOutRequestedRef.current = false;
    setPendingUnlockKey(null);
    pendingUnlockOwnerRef.current = null;
    biometricEnrollmentMissingRef.current = false;
    setPassphrase("");
    setConfirmPassphrase("");
    setRecoveryKey("");
    setRecoveryKeyInput("");
    setStep("checking");
    autoGeneratedPromptedRef.current = false;
    return () => { cancelAttempt(); };
  }, [cancelAttempt, ownerId]);

  useEffect(() => {
    let cancelled = false;
    if (Capacitor.isNativePlatform()) {
      void VaultBootstrapService.getBiometricLabel().then((label) => {
        if (!cancelled) setBiometricLabel(label);
      });
    }
    return () => { cancelled = true; };
  }, []);
  // React state updates after an event. These guards make the underlying vault
  // operation idempotent when Enter and a pointer action land in the same turn.
  const createPassphraseAttemptRef = useRef(false);
  const recoveryContinueAttemptRef = useRef(false);
  const nativeTestConfig = useNativeTestConfig();
  const shouldPreferPassphraseUnlock =
    preferPassphraseUnlockForAutomation(nativeTestConfig);
  const skipGeneratedUnlockForAutomation =
    shouldSkipGeneratedVaultUnlockForAutomation();
  const hostname = useHostname();
  const currentRpId = resolvePasskeyRpId({
    isNative: Capacitor.isNativePlatform(),
    hostname: hostname,
  });

  const { isVaultUnlocked, unlockVault } = useVault();

  useEffect(() => {
    const handleGeneratedUnlockCancelled = (event: Event) => {
      const detail = (event as CustomEvent<{
        userId?: unknown;
        mode?: unknown;
      }>).detail;
      if (detail?.userId !== ownerId || detail.mode !== vaultMode) return;

      generatedUnlockCancelledRef.current = true;
      setUnlockWithPassphraseFallback(true);
      setError(null);
    };

    window.addEventListener(
      GENERATED_UNLOCK_CANCELLED_EVENT,
      handleGeneratedUnlockCancelled,
    );
    return () => {
      window.removeEventListener(
        GENERATED_UNLOCK_CANCELLED_EVENT,
        handleGeneratedUnlockCancelled,
      );
    };
  }, [ownerId, vaultMode]);

  // Notify parent of step changes
  useEffect(() => {
    onStepChange?.(step);
  }, [step, onStepChange]);

  // Probe once the create screen is up, so the offer is either there when the
  // passphrase is submitted or not offered at all. A device with no platform
  // authenticator never sees the row, which is the same outcome the separate
  // screen reached by never appearing.
  useEffect(() => {
    if (step !== "create" || !enableGeneratedDefault) return;
    let cancelled = false;
    void (async () => {
      try {
        const capability = await VaultMethodService.getCapabilityMatrix();
        if (cancelled) return;
        setCreateQuickUnlockMethod(
          capability.recommendedMethod === "passphrase"
            ? null
            : capability.recommendedMethod,
        );
      } catch {
        // Unavailable is the safe answer: the vault is still created with a
        // passphrase, exactly as it is on a device that cannot do this.
        if (!cancelled) setCreateQuickUnlockMethod(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enableGeneratedDefault, step]);

  const isPasskeyQuickUnlock =
    createQuickUnlockMethod === "generated_default_web_prf" ||
    createQuickUnlockMethod === "generated_default_native_passkey_prf";
  const createQuickUnlockLabel = isPasskeyQuickUnlock ? "Passkey" : biometricLabel;

  const recoveryKeyDisclosureActive =
    step === "recovery" && Boolean(recoveryKey);
  useLayoutEffect(() => {
    onRecoveryKeyDisclosureChange?.(recoveryKeyDisclosureActive);

    return () => {
      if (recoveryKeyDisclosureActive) {
        onRecoveryKeyDisclosureChange?.(false);
      }
    };
  }, [onRecoveryKeyDisclosureChange, recoveryKeyDisclosureActive]);

  const isGeneratedVaultMode =
    vaultMode === "generated_default_native_biometric" ||
    vaultMode === "generated_default_web_prf" ||
    vaultMode === "generated_default_native_passkey_prf";
  const hasActiveGeneratedWrapper =
    isGeneratedVaultMode && availableGeneratedMethod === vaultMode;
  const shouldShowPassphraseUnlock =
    !hasActiveGeneratedWrapper || unlockWithPassphraseFallback;

  // A filled password leaves the cursor in front of it. Typing should carry on after it, so a cursor
  // still at the very start moves to the end. One the person placed or a selection is left alone.
  const moveCursorAfterPassword = useCallback((field: HTMLInputElement) => {
    const end = field.value.length;
    if (!end || document.activeElement !== field || field.selectionStart !== 0 || field.selectionEnd !== 0) return;
    field.setSelectionRange(end, end);
  }, []);

  // Password managers can autofill the vault password without firing React's
  // onChange or CSS animationstart on initial paint. Probe the DOM input on
  // mount and briefly after so the Unlock button activates immediately.
  useEffect(() => {
    if (step !== "unlock" || !shouldShowPassphraseUnlock) return;
    let cancelled = false;
    const syncAutofillState = () => {
      if (cancelled) return;
      const el = unlockPasswordRef.current;
      if (!el) return;
      if (el.value) {
        setPassphrase(el.value);
        setPasswordAutofilled(true);
        moveCursorAfterPassword(el);
        return;
      }
      const matchesAutofillSelector = (selector: string): boolean => {
        try {
          // Guard against synthetic DOM engines (e.g. jsdom/nwsapi) where unknown
          // autofill pseudo-classes match every element unconditionally.
          const probe = document.createElement("input");
          return !probe.matches(selector) && el.matches(selector);
        } catch {
          return false;
        }
      };
      if (
        matchesAutofillSelector(":-webkit-autofill") ||
        matchesAutofillSelector(":autofill")
      ) {
        setPasswordAutofilled(true);
      }
    };
    syncAutofillState();
    const t1 = window.setTimeout(syncAutofillState, 150);
    const t2 = window.setTimeout(syncAutofillState, 600);
    return () => {
      cancelled = true;
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [step, shouldShowPassphraseUnlock, moveCursorAfterPassword]);
  const createPassphraseTooShort =
    step === "create" && passphrase.length > 0 && passphrase.length < 8;
  const createPassphraseMismatch =
    step === "create" &&
    confirmPassphrase.length > 0 &&
    passphrase !== confirmPassphrase;
  const createPassphraseHelperText = createPassphraseTooShort
    ? "Minimum 8 characters required."
    : createPassphraseMismatch
      ? "Passwords do not match."
      : null;
  const canCreatePassphrase =
    !isUnlocking &&
    !passphraseComposing &&
    !confirmPassphraseComposing &&
    passphrase.length >= 8 &&
    passphrase === confirmPassphrase;

  const generatedUnlockLabel =
    vaultMode === "generated_default_web_prf" ||
    vaultMode === "generated_default_native_passkey_prf"
      ? "Passkey"
      : vaultMode === "generated_default_native_biometric"
        ? biometricLabel
        : "Secure unlock";
  const compactGeneratedUnlockLabel = availableGeneratedMethod === "generated_default_native_biometric" ? biometricLabel : "Passkey";
  // The web passkey (PRF) path requires a usable platform authenticator. When
  // the browser cannot provide one, the passkey method is unsupported here, so
  // we hide every passkey re-attempt affordance and never invite the user back
  // into a WebAuthn call that can only hang. Native passkey/biometric modes are
  // not affected because they manage their own availability.
  const webPasskeyUnsupported =
    !Capacitor.isNativePlatform() &&
    vaultMode === "generated_default_web_prf" &&
    webPrfDecision === "unavailable";
  const hasGeneratedUnlockAlternative = Boolean(availableGeneratedMethod);
  const showVaultKeyAlternative =
    hasActiveGeneratedWrapper && !unlockWithPassphraseFallback;
  // Whenever the password form is shown and this device supports an enrolled
  // passkey/biometric wrapper, keep the quick-unlock option uniformly in the
  // quiet "Can't get in?" escape row (never replacing it with a separate error
  // button or dropping it on wrong-password / passkey failure).
  const showPasskeyFallbackAlternative =
    shouldShowPassphraseUnlock &&
    hasGeneratedUnlockAlternative &&
    !webPasskeyUnsupported;
  const showRecoveryAlternative = true;
  const hasUnlockFallback =
    showVaultKeyAlternative ||
    showPasskeyFallbackAlternative ||
    (showRecoveryAlternative && !onSignOut);
  const finalizeUnlock = useCallback(async (
    decryptedKey: string,
    attempt: VaultUnlockAttempt,
    prefetchedTokenPromise?: Promise<{ token: string; expiresAt: number }>,
  ): Promise<boolean> => {
    if (!isCurrentAttempt(attempt)) {
      return false;
    }
    try {
      const { token, expiresAt } = await (prefetchedTokenPromise ?? VaultService.getOrIssueVaultOwnerToken(ownerId));
      if (!isCurrentAttempt(attempt)) {
        return false;
      }
      VaultService.setVaultCheckCache(ownerId, true);
      if (unlockVault(decryptedKey, token, expiresAt) === false) return false;
      passphraseComposingRef.current = false;
      confirmPassphraseComposingRef.current = false;
      setPassphrase("");
      setConfirmPassphrase("");
      setRecoveryKeyInput("");
      setRecoveryKey("");
      setPassphraseComposing(false);
      setConfirmPassphraseComposing(false);
      setPendingUnlockKey(null);
      pendingUnlockOwnerRef.current = null;
      onSuccess({ mode: vaultMode });
      return true;
    } catch (tokenError) {
      if (!isCurrentAttempt(attempt)) return false;
      console.error("Failed to issue VAULT_OWNER token:", tokenError);
      toast.error("Vault opened, but we could not complete access setup. Please try again.");
      return false;
    }
  }, [isCurrentAttempt, onSuccess, unlockVault, ownerId, vaultMode]);

  const handleConfirmSignOut = useCallback(async () => {
    if (!onSignOut || isSigningOut || signOutRequestedRef.current) {
      return;
    }
    signOutRequestedRef.current = true;
    cancelAttempt();
    setPendingUnlockKey(null);
    setIsSigningOut(true);
    setIsUnlocking(false);
    try {
      await onSignOut();
    } catch (signOutError) {
      signOutRequestedRef.current = false;
      console.error("Vault sign-out escape failed:", signOutError);
      const message = "We could not sign out. Please try again.";
      setError(message);
      toast.error(message);
    } finally {
      setIsSigningOut(false);
    }
  }, [cancelAttempt, isSigningOut, onSignOut]);

  const handleShowRecoveryKey = useCallback(() => {
    switchUnlockMethod();
    passphraseComposingRef.current = false;
    confirmPassphraseComposingRef.current = false;
    setPassphrase("");
    setConfirmPassphrase("");
    setRecoveryKeyInput("");
    setConfirmPassphraseComposing(false);
    setStep("recovery");
  }, [switchUnlockMethod]);

  // Initial Vault Status Check
  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const isCurrent = () => !cancelled && isValidatedAuthSessionOwnerCurrent({ userId: ownerId, generation: ownerBrowserGeneration }) && currentUserIdRef.current === ownerId && !signOutRequestedRef.current;
    const MAX_SESSION_RESTORE_ATTEMPTS = 3;

    const checkStatus = async (restoreAttempt = 0, readAttempt = 0) => {
      if (!isCurrent()) return;
      try {
        setIsRestoringSession(false);
        // Start the vault-state read in parallel with the existence check so a
        // cold backend pays a single round-trip latency instead of two
        // sequential cold calls (which made the first unlock feel slow). The
        // state read is only awaited on the has-vault branch; if no vault
        // exists we ignore it (and swallow its rejection to avoid an unhandled
        // promise warning).
        const vaultStatePromise = VaultService.getVaultState(ownerId);
        vaultStatePromise.catch(() => undefined);

        const hasVault = await VaultService.checkVault(ownerId);
        if (!isCurrent()) return;
        if (!hasVault) {
          if (!allowVaultCreation) {
            setStep("setup_required");
            return;
          }
          setVaultMode("passphrase");
          setUnlockWithPassphraseFallback(false);
          // Fresh vault creation is part of the same canonical credential
          // surface as unlock. Do not insert a second education screen here:
          // it adds height above the native keyboard and makes callers such as
          // Connections look like a different vault implementation.
          setStep("create");
          return;
        }

        try {
          const vaultData = await vaultStatePromise;
          if (!isCurrent()) return;
          const preferPassphraseForAutomation =
            shouldSkipGeneratedVaultUnlockForAutomation();
          const primaryWrapper = VaultService.getPrimaryWrapper(vaultData);
          const quickMethodCandidates: VaultMethod[] = Capacitor.isNativePlatform()
            ? [
                "generated_default_native_biometric",
                "generated_default_native_passkey_prf",
              ]
            : ["generated_default_web_prf"];
          const [deviceWrapperId, quickUnlockTrust] = await Promise.all([
            Capacitor.isNativePlatform()
              ? VaultBootstrapService.getDeviceBiometricWrapperId(ownerId).catch(() => "default")
              : Promise.resolve("default"),
            isQuickUnlockTrustRequired()
              ? VaultQuickUnlockTrustLocalService.load(ownerId)
              : Promise.resolve(null),
          ]);
          if (!isCurrent()) return;
          const quickMethod =
            quickMethodCandidates
              .map((method) => VaultService.getWrapperByMethod(vaultData, method,
                method === "generated_default_native_biometric" ? { wrapperId: deviceWrapperId } : undefined))
              .find((wrapper) => !!wrapper) ?? null;
          const nextQuickMethod = (quickMethod?.method as GeneratedVaultKeyMode | undefined) ?? null;
          setAvailableGeneratedMethod(nextQuickMethod);
          // On the phone the quick method starts by itself only once it has
          // unlocked the vault on this device; before that the gate opens on
          // the passphrase form with the quick method one tap away (B38).
          const quickUnlockUntrusted =
            isQuickUnlockTrustRequired() &&
            !!nextQuickMethod &&
            quickUnlockTrust?.method !== nextQuickMethod;
          const primaryPrefersQuickMethod =
            vaultData.primaryMethod === "generated_default_native_biometric" ||
            vaultData.primaryMethod === "generated_default_web_prf" ||
            vaultData.primaryMethod === "generated_default_native_passkey_prf";

          if (primaryPrefersQuickMethod && !nextQuickMethod) {
            setVaultMode("passphrase");
            setUnlockWithPassphraseFallback(true);
          } else if (
            preferPassphraseForAutomation &&
            VaultService.getWrapperByMethod(vaultData, "passphrase")
          ) {
            setVaultMode("passphrase");
            setUnlockWithPassphraseFallback(true);
          } else if (primaryPrefersQuickMethod && nextQuickMethod) {
            setVaultMode(nextQuickMethod);
            setUnlockWithPassphraseFallback(
              preferPassphraseForAutomation ||
                quickUnlockUntrusted ||
                isGeneratedUnlockCancelled(ownerId, nextQuickMethod),
            );
          } else if (
            primaryWrapper.method === "generated_default_native_biometric" ||
            primaryWrapper.method === "generated_default_web_prf" ||
            primaryWrapper.method === "generated_default_native_passkey_prf"
          ) {
            setVaultMode(primaryWrapper.method);
            setUnlockWithPassphraseFallback(preferPassphraseForAutomation || quickUnlockUntrusted);
          } else {
            setVaultMode(vaultData.primaryMethod);
            setUnlockWithPassphraseFallback(false);
          }
        } catch (metadataError) {
          const errObj = metadataError as { status?: unknown; code?: unknown; name?: unknown } | null | undefined;
          const isVaultMissing =
            errObj?.name === "VaultNotFoundError" ||
            errObj?.code === "VAULT_NOT_FOUND" ||
            errObj?.status === 404;
          if (isVaultMissing) {
            // Cached vault presence disagreed with the active environment
            // (for example after switching from UAT to Dark Production). Clear
            // the stale cache and route cleanly into vault creation / setup.
            VaultService.setVaultCheckCache?.(ownerId, false);
            if (!isCurrent()) return;
            if (!allowVaultCreation) {
              setStep("setup_required");
              return;
            }
            setVaultMode("passphrase");
            setUnlockWithPassphraseFallback(false);
            setStep("create");
            return;
          }
          // A failed metadata read is not evidence of a passphrase Vault.
          // In particular, terminal account errors must never select unlock.
          throw metadataError;
        }
        setStep("unlock");
      } catch (err) {
        if (!isCurrent()) return;
        // A Firebase session still restoring is not a Vault failure -- it is
        // evidence we asked before a token existed. Show a transient
        // "restoring" state and retry a bounded number of times instead of
        // surfacing a hard failure for what is, in most cases, a race that
        // resolves within a second.
        if (
          err instanceof VaultAuthSessionNotReadyError &&
          restoreAttempt < MAX_SESSION_RESTORE_ATTEMPTS
        ) {
          if (!isCurrent()) return;
          setIsRestoringSession(true);
          setError(null);
          await new Promise((resolve) => setTimeout(resolve, 500));
          if (!isCurrent()) return;
          await checkStatus(restoreAttempt + 1, readAttempt);
          return;
        }

        if (isRetryableVaultReadError(err) && readAttempt < VAULT_READ_RETRY_DELAYS_MS.length) {
          const retry = () => {
            if (!isCurrent()) return;
            if (!isNetworkOnline() || document.visibilityState === "hidden") {
              retryTimer = setTimeout(retry, VAULT_READ_RETRY_DELAYS_MS[readAttempt]);
              return;
            }
            setError(null);
            void checkStatus(restoreAttempt, readAttempt + 1);
          };
          retryTimer = setTimeout(retry, VAULT_READ_RETRY_DELAYS_MS[readAttempt]);
        }

        console.error("Vault status check failed:", err);
        setIsRestoringSession(false);
        const errorCode =
          typeof (err as { code?: unknown } | null | undefined)?.code === "string"
            ? (err as { code: string }).code
            : null;
        const errorHint =
          typeof (err as { hint?: unknown } | null | undefined)?.hint === "string"
            ? (err as { hint: string }).hint
            : null;
        if (errorCode === "DATABASE_UNAVAILABLE") {
          setError(errorHint || toInvestorMessage("LOCAL_BACKEND_UNAVAILABLE"));
        } else {
          setError(toInvestorMessage("VAULT_STATUS_UNAVAILABLE"));
        }
      }
    };
    void checkStatus();
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [
    allowVaultCreation,
    checkAttempt,
    nativeTestConfig.vaultPassphrase,
    shouldPreferPassphraseUnlock,
    ownerId,
    ownerBrowserGeneration,
  ]);

  useLayoutEffect(() => {
    if (step !== "unlock") {
      return;
    }
    const testPassphrase = getNativeUiTestVaultPassphrase();
    if (!testPassphrase || !shouldSkipGeneratedVaultUnlockForAutomation()) {
      return;
    }
    setUnlockWithPassphraseFallback(true);
    setPassphrase(testPassphrase);
  }, [step, nativeTestConfig.vaultPassphrase]);

  const handleCreatePassphrase = async () => {
    if (isUnlocking || createPassphraseAttemptRef.current ||
        passphraseComposingRef.current || confirmPassphraseComposingRef.current) {
      return;
    }
    if (passphrase.length < 8) {
      toast.error("Use at least 8 characters.");
      return;
    }
    if (passphrase !== confirmPassphrase) {
      toast.error("Passwords do not match.");
      return;
    }

    const attempt = beginAttempt();
    if (!attempt) return;
    createPassphraseAttemptRef.current = true;
    setIsUnlocking(true);
    onCreateBusyChange?.(true);
    try {
      setError(null);
      // 1. Generate encrypted vault data
      const vaultData = await VaultService.createVault(passphrase);
      const vaultKeyHash = await VaultService.hashVaultKey(vaultData.vaultKeyHex);
      if (!isCurrentAttempt(attempt)) return;

      // 2. Save multi-wrapper vault state (mandatory passphrase wrapper)
      await VaultService.setupVaultState(ownerId, {
        vaultKeyHash,
        primaryMethod: "passphrase",
        recoveryEncryptedVaultKey: vaultData.recoveryEncryptedVaultKey,
        recoverySalt: vaultData.recoverySalt,
        recoveryIv: vaultData.recoveryIv,
        wrappers: [
          {
            method: "passphrase",
            encryptedVaultKey: vaultData.encryptedVaultKey,
            salt: vaultData.salt,
            iv: vaultData.iv,
          },
        ],
      });

      // 3. Verify state persisted correctly before moving ahead.
      const persistedState = await VaultService.getVaultState(ownerId);
      await VaultService.assertVaultKeyMatchesState(
        persistedState,
        vaultData.vaultKeyHex
      );
      if (!VaultService.getWrapperByMethod(persistedState, "passphrase")) {
        throw new Error("Vault setup verification failed: password wrapper missing.");
      }
      if (!isCurrentAttempt(attempt)) return;

      setVaultMode("passphrase");
      VaultService.setVaultCheckCache(ownerId, true);
      setRecoveryKey(vaultData.recoveryKey);
      setStep("recovery"); // Show recovery key dialog
    } catch (err: any) {
      if (!isCurrentAttempt(attempt)) return;
      console.error("Create vault error:", err);
      toast.error(err.message || "We could not create your Vault. Please try again.");
    } finally {
      createPassphraseAttemptRef.current = false;
      onCreateBusyChange?.(false);
      finishAttempt(attempt);
    }
  };

  const handleCreatePassphraseSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (suppressComposingSubmitRef.current) {
      suppressComposingSubmitRef.current = false;
      return;
    }
    if (!canCreatePassphrase || passphraseComposingRef.current || confirmPassphraseComposingRef.current) {
      return;
    }
    void handleCreatePassphrase();
  };

  const handleUnlockPassphraseWith = useCallback(async (passphraseValue: string) => {
    const attempt = beginAttempt();
    if (!attempt) return;
    setIsUnlocking(true);
    try {
      setError(null);
      // Try the warm vault snapshot first to avoid paying a redundant serial
      // round-trip on happy-path unlock; on mismatch, fall back to a forced
      // fresh fetch so a passphrase rotated on another device always works.
      let vaultData = await VaultService.getVaultState(ownerId);
      let decryptedKey = await VaultService.unlockWithMethod({
        state: vaultData,
        method: "passphrase",
        secretMaterial: passphraseValue,
      });
      if (!decryptedKey) {
        vaultData = await VaultService.getVaultState(ownerId, { forceFresh: true });
        decryptedKey = await VaultService.unlockWithMethod({
          state: vaultData,
          method: "passphrase",
          secretMaterial: passphraseValue,
        });
      }

      if (decryptedKey) {
        if (!isCurrentAttempt(attempt)) return;
        // Overlap owner-token issuance with optional capability discovery so
        // unlock completes in one RTT instead of two sequential waits.
        const ownerTokenPromise = VaultService.getOrIssueVaultOwnerToken(ownerId);
        ownerTokenPromise.catch(() => undefined);
        trackEvent("vault_unlock_result", { method: "passphrase", result: "success" });
        if (enableGeneratedDefault) {
          try {
          const capability = await VaultMethodService.getCapabilityMatrix();
          if (capability.recommendedMethod !== "passphrase") {
            const deviceWrapperId = capability.recommendedMethod === "generated_default_native_biometric"
              ? await VaultBootstrapService.getDeviceBiometricWrapperId(ownerId).catch(() => "default")
              : undefined;
            const hasRecommendedWrapper = VaultService.getWrapperByMethod(vaultData,
              capability.recommendedMethod, deviceWrapperId ? { wrapperId: deviceWrapperId } : undefined) !== null &&
              !(capability.recommendedMethod === "generated_default_native_biometric" && biometricEnrollmentMissingRef.current);
            const promptState = await VaultMethodPromptLocalService.load(ownerId);
            const dismissedForRecommendedMethod =
              promptState?.dismissed_for_method === capability.recommendedMethod &&
              promptState?.dismissed_for_rp_id === currentRpId;
            if (!isCurrentAttempt(attempt)) return;

            if (!hasRecommendedWrapper && !dismissedForRecommendedMethod) {
              pendingUnlockOwnerRef.current = ownerId;
              setPendingUnlockKey(decryptedKey);
              setRecommendedQuickMethod(capability.recommendedMethod);
              passphraseComposingRef.current = false;
              confirmPassphraseComposingRef.current = false;
              setPassphrase("");
              setConfirmPassphrase("");
              setPassphraseComposing(false);
              setConfirmPassphraseComposing(false);
              setStep("method");
              return;
            }
          }
          } catch {
            // The verified passphrase remains authoritative when optional
            // device discovery or preference storage is unavailable.
            if (!isCurrentAttempt(attempt)) return;
          }
        }
        await finalizeUnlock(decryptedKey, attempt, ownerTokenPromise);
      } else {
        if (!isCurrentAttempt(attempt)) return;
        trackEvent("vault_unlock_result", {
          method: "passphrase",
          result: "expected_error",
          error_class: "no_match",
        });
        const message = "That password did not match. Please try again.";
        setError(message);
        toast.error(message);
      }
    } catch (err: any) {
      if (!isCurrentAttempt(attempt)) return;
      console.error("Unlock error:", err);
      if (isWebAuthnCancellationError(err)) {
        setError(null);
        return;
      }
      trackEvent("vault_unlock_result", {
        method: "passphrase",
        result: "error",
        error_class: err?.name ?? "unknown",
      });
      const message = toInvestorVaultUnlockError(err);
      setError(message);
      toast.error(message);
    } finally {
      finishAttempt(attempt);
    }
  }, [beginAttempt, currentRpId, enableGeneratedDefault, finalizeUnlock, finishAttempt, isCurrentAttempt, ownerId]);

  const handleUnlockPassphrase = useCallback(async () => {
    if (passphraseComposingRef.current) return;
    const field = unlockPasswordRef.current;
    const typed = field?.value || passphrase;
    // Still withheld by the browser: put the person in the field rather than do nothing.
    if (!typed) { field?.focus(); return; }
    if (typed !== passphrase) setPassphrase(typed);
    return handleUnlockPassphraseWith(typed);
  }, [handleUnlockPassphraseWith, passphrase]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const bridge = window.__HUSHH_NATIVE_TEST__;
    if (!bridge?.enabled) {
      return;
    }

    const liveConfig = getNativeTestConfig();
    const testPassphrase = liveConfig.vaultPassphrase?.trim();
    if (!testPassphrase || step !== "unlock" || !isNativeUiTestSession(liveConfig)) {
      return;
    }

    bridge.triggerVaultUnlock = () => {
      if (isUnlocking) {
        return;
      }
      setUnlockWithPassphraseFallback(true);
      setPassphrase(testPassphrase);
      void handleUnlockPassphraseWith(testPassphrase);
    };

    if (shouldPreferPassphraseUnlock) {
      setUnlockWithPassphraseFallback(true);
      setPassphrase(testPassphrase);
      void handleUnlockPassphraseWith(testPassphrase);
    }

    return () => {
      if (window.__HUSHH_NATIVE_TEST__) {
        window.__HUSHH_NATIVE_TEST__.triggerVaultUnlock = null;
      }
    };
  }, [handleUnlockPassphraseWith, isUnlocking, shouldPreferPassphraseUnlock, step]);

  useEffect(() => {
    if (step !== "method" || !isNativeUiTestSession() || !pendingUnlockKey || pendingUnlockOwnerRef.current !== ownerId) {
      return;
    }
    void (async () => {
      const attempt = beginAttempt();
      if (!attempt) return;
      try {
      if (recommendedQuickMethod) {
        try {
          await VaultMethodPromptLocalService.dismiss(
            ownerId,
            recommendedQuickMethod,
            currentRpId
          );
        } catch (dismissError) {
          console.warn("[VaultFlow] UITest quick-unlock dismissal failed:", dismissError);
        }
      }
      await finalizeUnlock(pendingUnlockKey, attempt);
      } finally { finishAttempt(attempt); }
    })();
  }, [
    currentRpId,
    beginAttempt,
    finishAttempt,
    finalizeUnlock,
    pendingUnlockKey,
    recommendedQuickMethod,
    step,
    ownerId,
  ]);

  const handleUnlockGeneratedDefault = useCallback(
    async (source: GeneratedUnlockAttemptSource = "user", selectedMode: VaultMode = vaultMode) => {
      if (
        generatedUnlockAttemptRef.current ||
        !isGeneratedVaultKeyMode(selectedMode)
      ) {
        return;
      }
      const generatedMode = selectedMode;
      const claim = claimGeneratedUnlock(
        flowInstanceRef.current,
        ownerId,
        generatedMode,
        source,
      );
      if (claim === "cancelled") {
        generatedUnlockCancelledRef.current = true;
        setUnlockWithPassphraseFallback(true);
        setError(null);
        return;
      }
      if (claim === "busy") {
        return;
      }
      const attempt = beginAttempt();
      if (!attempt) {
        releaseGeneratedUnlock(flowInstanceRef.current);
        return;
      }
      attempt.generatedMode = generatedMode;
      generatedUnlockAttemptRef.current = true;
      setIsUnlocking(true);
      try {
        setError(null);
        if (
          Capacitor.isNativePlatform() &&
          generatedMode === "generated_default_web_prf"
        ) {
          throw new Error(
            toInvestorMessage("VAULT_PASSKEY_ENROLL_REQUIRED")
          );
        }
        const vaultData = await VaultService.getVaultState(ownerId);
        const deviceWrapperId = generatedMode === "generated_default_native_biometric"
          ? await VaultBootstrapService.getDeviceBiometricWrapperId(ownerId)
          : undefined;
        if (!isCurrentAttempt(attempt)) return;
        const generatedWrapper = VaultService.getWrapperByMethod(vaultData, generatedMode, {
          wrapperId:
            deviceWrapperId ?? (vaultData.primaryMethod === generatedMode
              ? vaultData.primaryWrapperId
              : undefined),
        });
        if (!generatedWrapper) {
          throw new Error("Quick unlock is not enabled on this device yet.");
        }
        const decryptedKey = await VaultService.unlockGeneratedDefaultVault({
          userId: ownerId,
          wrapperId: generatedWrapper.wrapperId,
          signal: attempt.controller.signal,
          timeoutMs: source === "automatic" ? 6000 : undefined,
          requestId: attempt.requestId,
          encryptedVaultKey: generatedWrapper.encryptedVaultKey,
          salt: generatedWrapper.salt,
          iv: generatedWrapper.iv,
          keyMode: generatedWrapper.method,
          authMethod: generatedWrapper.method,
          passkeyCredentialId: generatedWrapper.passkeyCredentialId,
          passkeyPrfSalt: generatedWrapper.passkeyPrfSalt,
          passkeyRpId: generatedWrapper.passkeyRpId,
        });

        if (!decryptedKey) {
          throw new Error("Quick unlock is not ready. Use your password.");
        }

        await VaultService.assertVaultKeyMatchesState(vaultData, decryptedKey);
        if (!isCurrentAttempt(attempt)) return;
        if (!(await finalizeUnlock(decryptedKey, attempt))) {
          throw new Error("We could not complete Vault access. Please try again.");
        }
        const telemetryMethod =
          generatedMode === "generated_default_native_biometric"
            ? "native_biometric"
            : generatedMode === "generated_default_native_passkey_prf"
              ? "native_passkey"
              : "passkey_prf";
        trackEvent("vault_unlock_result", { method: telemetryMethod, result: "success" });
        // This device has now unlocked with the quick method: from the next
        // launch on the gate may start it by itself.
        void VaultQuickUnlockTrustLocalService.mark(ownerId, generatedMode);
      } catch (err: any) {
        if (!isCurrentAttempt(attempt)) return;
        if (err?.code === "VAULT_DEVICE_WRAPPER_UNAVAILABLE") biometricEnrollmentMissingRef.current = true;
        // A duplicate caller is rejected before it can reach the browser. The
        // original ceremony remains active and owns the visible prompt.
        if (isDuplicateWebAuthnError(err)) {
          return;
        }
        if (isWebAuthnCancellationError(err) || (source === "automatic" && err?.code === "WEBAUTHN_TIMEOUT")) {
          generatedUnlockCancelledRef.current = true;
          markGeneratedUnlockCancelled(
            flowInstanceRef.current,
            ownerId,
            generatedMode,
          );
          setUnlockWithPassphraseFallback(true);
          setError(null);
          return;
        }
        console.error("Generated vault unlock failed:", err);
        const telemetryMethod =
          generatedMode === "generated_default_native_biometric"
            ? "native_biometric"
            : generatedMode === "generated_default_native_passkey_prf"
              ? "native_passkey"
              : "passkey_prf";
        trackEvent("vault_unlock_result", {
          method: telemetryMethod,
          result: "error",
          error_class: err?.name ?? "unknown",
        });
        // Google Password Manager and the platform authenticator can fail
        // after opening their UI. Keep that outcome session-scoped too: a
        // focus-driven remount must not immediately reopen the same ceremony.
        // The visible Passkey action explicitly clears this block and is the
        // only way to begin another attempt.
        generatedUnlockCancelledRef.current = true;
        markGeneratedUnlockCancelled(
          flowInstanceRef.current,
          ownerId,
          generatedMode,
        );
        setUnlockWithPassphraseFallback(true);
        const message = toInvestorVaultUnlockError(err);
        setError(message);
      } finally {
        if (isCurrentAttempt(attempt)) {
          generatedUnlockAttemptRef.current = false;
          releaseGeneratedUnlock(flowInstanceRef.current);
          finishAttempt(attempt);
        }
      }
    },
    [beginAttempt, finalizeUnlock, finishAttempt, isCurrentAttempt, ownerId, vaultMode],
  );

  const handleRetryGeneratedUnlock = useCallback((selectedMode: VaultMode = vaultMode) => {
    if (attemptRef.current || !isGeneratedVaultKeyMode(selectedMode)) return;
    generatedUnlockCancelledRef.current = false;
    clearGeneratedUnlockCancellation(ownerId, selectedMode);
    setVaultMode(selectedMode);
    setError(null);
    setUnlockWithPassphraseFallback(false);
    void handleUnlockGeneratedDefault("user", selectedMode);
  }, [handleUnlockGeneratedDefault, ownerId, vaultMode]);

  const handleRecoveryKeySubmit = async () => {
    const attempt = beginAttempt();
    if (!attempt) return;
    setIsUnlocking(true);
    try {
      setError(null);
      // Same freshness requirement as the passphrase path: a stale cached
      // wrapper must never be why a correct recovery key looks wrong.
      const vaultData = await VaultService.getVaultState(ownerId, { forceFresh: true });
      const decryptedKey = await VaultService.unlockVaultWithRecoveryKey(
        recoveryKeyInput,
        vaultData.recoveryEncryptedVaultKey,
        vaultData.recoverySalt,
        vaultData.recoveryIv
      );

      if (decryptedKey) {
        await VaultService.assertVaultKeyMatchesState(vaultData, decryptedKey);
        await finalizeUnlock(decryptedKey, attempt);
      } else {
        if (!isCurrentAttempt(attempt)) return;
        const message = "That recovery key did not match. Please try again.";
        setError(message);
        toast.error(message);
      }
    } catch (err: unknown) {
      if (!isCurrentAttempt(attempt)) return;
      console.error("Recovery key unlock failed:", err);
      const message = toInvestorVaultUnlockError(err);
      setError(message);
      toast.error(message);
    } finally {
      finishAttempt(attempt);
    }
  };

  const handleCopyRecoveryKey = async () => {
    const copiedToClipboard = await copyToClipboard(recoveryKey);
    if (!copiedToClipboard) {
      toast.error("Could not copy the recovery key on this device.");
      return;
    }

    setCopied(true);
    toast.success("Recovery key copied to clipboard");
    setTimeout(() => setCopied(false), 2000);
  };

  const handleRecoveryKeyContinue = async () => {
    if (isUnlocking || recoveryContinueAttemptRef.current) {
      return;
    }
    const attempt = beginAttempt();
    if (!attempt) return;
    recoveryContinueAttemptRef.current = true;
    setIsUnlocking(true);
    try {
      // Auto-unlock now that unique key is saved
      const vaultData = await VaultService.getVaultState(ownerId);
      const passphraseWrapper = VaultService.getWrapperByMethod(
        vaultData,
        "passphrase"
      );
      let decryptedKey: string | null = null;

      if (passphraseWrapper && passphrase) {
        decryptedKey = await VaultService.unlockWithMethod({
          state: vaultData,
          method: "passphrase",
          secretMaterial: passphrase,
        });
      }

      if (!decryptedKey) {
        throw new Error("Auto-unlock returned empty vault key.");
      }
      if (!isCurrentAttempt(attempt)) return;

      // The answer was already given on the create screen, so this applies it
      // rather than asking again on a third screen.
      //
      // Applied HERE, on this tap, and not inside the create submit: registering
      // a passkey requires a recent user gesture, and creating the vault spends
      // seconds on key derivation first -- long enough for browsers to consider
      // the original tap stale and refuse the prompt. Continue is a fresh tap.
      if (vaultMode === "passphrase" && enableGeneratedDefault && createQuickUnlockMethod) {
        if (createWantsQuickUnlock) {
          try {
            const result = await VaultMethodService.switchMethod({
              userId: ownerId,
              currentVaultKey: decryptedKey,
              displayName: user.displayName || user.email || "Hussh User",
              targetMethod: createQuickUnlockMethod,
              signal: attempt.controller.signal,
              requestId: attempt.requestId,
            });
            if (!isCurrentAttempt(attempt)) return;
            setVaultMode(result.method);
            toast.success(
              result.method === "generated_default_web_prf" ||
                result.method === "generated_default_native_passkey_prf"
                ? "Passkey unlock enabled."
                : "Biometric unlock enabled."
            );
          } catch (quickUnlockError) {
            if (!isCurrentAttempt(attempt)) return;
            // A refused or unavailable authenticator must not cost the vault
            // that was just created. The passphrase wrapper is already written,
            // so the only thing lost is the shortcut.
            if (!isWebAuthnCancellationError(quickUnlockError)) {
              console.warn("Quick unlock enable failed:", quickUnlockError);
              toast.error("Couldn't turn that on. Your password still works.");
            }
          }
        } else {
          try {
            await VaultMethodPromptLocalService.dismiss(
              ownerId,
              createQuickUnlockMethod,
              currentRpId
            );
          } catch (dismissError) {
            console.warn(
              "[VaultFlow] Failed to persist quick-unlock dismissal:",
              dismissError
            );
          }
        }
      }

      const finalized = await finalizeUnlock(decryptedKey, attempt);
      if (!finalized) return;
    } catch (err) {
      if (!isCurrentAttempt(attempt)) return;
      console.error("Auto-unlock after creation failed", err);
      // If auto-unlock fails, send user to unlock screen to try manually.
      toast.error(
        vaultMode === "passphrase"
          ? "Quick unlock was not available. Enter your password."
          : "Quick unlock was not available. Try password or recovery key."
      );
      setStep("unlock");
      return;
    } finally {
      recoveryContinueAttemptRef.current = false;
      finishAttempt(attempt);
    }
  };

  // For the web passkey path, detect up front whether a platform authenticator
  // is actually usable. The auto-prompt below waits on this result, so we never
  // fire a navigator.credentials.get() that can only hang and then reject.
  // Native platforms manage their own biometric availability and are left as
  // "available" so their existing auto-prompt behaviour is untouched.
  useEffect(() => {
    if (Capacitor.isNativePlatform()) {
      setWebPrfDecision("available");
      return;
    }
    if (vaultMode !== "generated_default_web_prf") {
      // The first web-PRF render still sees the previous mode's decision.
      // Only a completed browser probe may authorize an automatic prompt.
      setWebPrfDecision("unknown");
      return;
    }
    let cancelled = false;
    setWebPrfDecision("unknown");
    void (async () => {
      let available = false;
      try {
        available = await checkPrfSupport();
      } catch {
        available = false;
      }
      if (!cancelled) {
        setWebPrfDecision(available ? "available" : "unavailable");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [vaultMode]);

  // The web passkey auto-prompt is suppressed both while the availability
  // decision is still pending ("unknown") and when it resolves to
  // "unavailable". This is what closes the race: we never auto-fire the hanging
  // WebAuthn call before we know an authenticator exists.
  const webPrfAutoPromptBlocked =
    vaultMode === "generated_default_web_prf" &&
    !Capacitor.isNativePlatform() &&
    webPrfDecision !== "available";

  // When the browser has no usable platform authenticator, the passkey path is
  // simply not supported here, so do not offer or attempt it at all. Default
  // straight to the passphrase (vault key) method. WebAuthn support is required
  // for the passkey unlock; without it we must never fire navigator.credentials
  // .get(), which would only hang and then reject.
  useEffect(() => {
    if (
      webPrfDecision === "unavailable" &&
      vaultMode === "generated_default_web_prf" &&
      !Capacitor.isNativePlatform()
    ) {
      setUnlockWithPassphraseFallback(true);
    }
  }, [webPrfDecision, vaultMode]);

  useEffect(() => {
    const anotherHardGateIsActive =
      !isHardGate &&
      typeof document !== "undefined" &&
      document.documentElement.hasAttribute("data-vault-unlock-hard-gate");
    if (
      isVaultUnlocked ||
      anotherHardGateIsActive ||
      step !== "unlock" ||
      !hasActiveGeneratedWrapper ||
      skipGeneratedUnlockForAutomation ||
      unlockWithPassphraseFallback ||
      webPrfAutoPromptBlocked
    ) {
      return;
    }
    // Never start a second ceremony while one is already running. Without this,
    // a re-render that clears autoGeneratedPromptedRef can re-fire the prompt
    // and the browser rejects it with "A request is already pending."
    if (isUnlocking) return;
    if (autoGeneratedPromptedRef.current) return;
    autoGeneratedPromptedRef.current = true;
    if (
      isGeneratedVaultKeyMode(vaultMode) &&
      isGeneratedUnlockCancelled(ownerId, vaultMode)
    ) {
      generatedUnlockCancelledRef.current = true;
      setUnlockWithPassphraseFallback(true);
      setError(null);
      return;
    }
    void handleUnlockGeneratedDefault("automatic");
  }, [
    handleUnlockGeneratedDefault,
    hasActiveGeneratedWrapper,
    isUnlocking,
    isVaultUnlocked,
    isHardGate,
    skipGeneratedUnlockForAutomation,
    step,
    ownerId,
    unlockWithPassphraseFallback,
    vaultMode,
    webPrfAutoPromptBlocked,
  ]);

  // Last-resort escape for a user who can't unlock (forgot the vault key AND
  // recovery key). Only rendered on the HARD gate (VaultLockGuard passes
  // onSignOut); it shares the quiet fallback action row with the unlock methods.
  const recoveryKeyEscapeAction =
    step === "unlock" && showRecoveryAlternative ? (
      <Button
        variant="link"
        size="sm"
        showRipple={false}
        className={VAULT_ESCAPE_LINK_CLASS}
        data-testid={onSignOut ? "vault-use-recovery-key-escape" : "vault-use-recovery-key"}
        onPointerUp={(event) => {
          event.preventDefault();
          handleShowRecoveryKey();
        }}
        onClick={(event) => {
          event.preventDefault();
          handleShowRecoveryKey();
        }}
        disabled={isSigningOut}
      >
        Recovery key
      </Button>
    ) : null;
  const signOutAction = onSignOut ? (
    <button
      type="button"
      onPointerUp={(event) => {
        event.preventDefault();
        void handleConfirmSignOut();
      }}
      onClick={(event) => {
        event.preventDefault();
        void handleConfirmSignOut();
      }}
      disabled={isSigningOut}
      className={VAULT_ESCAPE_LINK_CLASS}
    >
      Sign out
    </button>
  ) : null;
  const signOutEscape = onSignOut ? (
    <div className="flex min-w-0 flex-col items-center justify-start gap-[var(--app-form-related-gap)] text-center type-footnote">
      {isSigningOut ? (
        <span className="flex h-11 items-center font-semibold text-muted-foreground">Signing out</span>
      ) : (
        <>
          <span className="text-muted-foreground">Can&apos;t get in?</span>
          <div className="flex min-h-11 flex-wrap items-start justify-center gap-x-2 gap-y-0">
            {recoveryKeyEscapeAction}
            {recoveryKeyEscapeAction ? (
              <span aria-hidden="true" className="leading-5 text-muted-foreground/50">·</span>
            ) : null}
            {signOutAction}
          </div>
        </>
      )}
    </div>
  ) : null;
  const signOutEscapeSection = signOutEscape ? (
    <div className="flex justify-center pt-[var(--app-form-section-gap)]">
      {signOutEscape}
    </div>
  ) : null;
  // Deleting is the last resort, so it sits behind its own closed question,
  // apart from unlocking and recovery. A destructive escape never flashes through a transient state. While an
  // unlock runs (an automatic passkey unlock can show this screen only for
  // that moment) it keeps its place, so the settled form does not move, but
  // it is neither visible nor reachable.
  const lostVaultDeleteBusy = isUnlocking || isSigningOut;
  const lostVaultDeleteEscape = onSignOut ? (
    <div
      data-vault-destructive-escape=""
      aria-hidden={isUnlocking || undefined}
      className={cn(
        "mx-auto flex max-w-[21rem] flex-col items-center text-center type-footnote",
        isUnlocking && "invisible",
      )}
    >
      <button
        type="button"
        data-testid="vault-last-resort-toggle"
        aria-expanded={lastResortOpen}
        className="inline-flex min-h-11 items-center justify-center gap-1 leading-5 text-muted-foreground underline-offset-2 hover:underline focus-visible:rounded-[var(--app-radius-sm)]"
        onClick={() => setLastResortOpen((open) => !open)}
        disabled={lostVaultDeleteBusy}
      >
        Lost every way in?
        <Icon icon={ChevronDown} size="sm" className={cn("transition-transform duration-[var(--motion-duration-sm)] ease-[var(--motion-ease-standard)] motion-reduce:transition-none", lastResortOpen && "rotate-180")} />
      </button>
      {lastResortOpen ? <button
        type="button"
        data-testid="vault-delete-and-start-fresh"
        className="min-h-11 inline-flex items-start justify-center font-semibold leading-5 text-[color:var(--app-destructive)] underline-offset-2 hover:underline focus-visible:rounded-[var(--app-radius-sm)]"
        onClick={() => setShowLostVaultDeletion(true)}
        disabled={lostVaultDeleteBusy}
      >
        Delete account and start fresh
      </button> : null}
    </div>
  ) : null;
  const hasUnlockMethodAlternative =
    showVaultKeyAlternative || showPasskeyFallbackAlternative;
  const hasUnlockRecoveryAlternative = Boolean(recoveryKeyEscapeAction);
  const showUnlockEscapeGroup =
    hasUnlockFallback || (onSignOut && showRecoveryAlternative);
  const triggerPasskeyEscape = (fromRecovery: boolean) => {
    switchUnlockMethod();
    setPassphrase("");
    if (fromRecovery) {
      setStep("unlock");
    }
    if (availableGeneratedMethod) {
      handleRetryGeneratedUnlock(availableGeneratedMethod);
    }
  };
  const handlePasskeyEscapePointerUp = (
    event: React.PointerEvent<HTMLButtonElement>,
    fromRecovery: boolean,
  ) => {
    event.preventDefault();
    passkeyEscapePointerHandledAtRef.current = Date.now();
    triggerPasskeyEscape(fromRecovery);
  };
  const handlePasskeyEscapeClick = (
    event: React.MouseEvent<HTMLButtonElement>,
    fromRecovery: boolean,
  ) => {
    event.preventDefault();
    if (
      passkeyEscapePointerHandledAtRef.current > 0 &&
      Date.now() - passkeyEscapePointerHandledAtRef.current < 400
    ) {
      passkeyEscapePointerHandledAtRef.current = 0;
      return;
    }
    triggerPasskeyEscape(fromRecovery);
  };
  const unlockSecondaryActions = showUnlockEscapeGroup ? (
    <div
      data-testid="vault-unlock-escape-group"
      className={cn(
        "mx-auto w-full pt-[var(--app-form-section-gap)] text-center",
        onSignOut ? "max-w-[42rem]" : "max-w-[21rem]",
      )}
    >
      {isSigningOut ? (
        <span className="flex h-11 items-center justify-center type-footnote font-semibold text-muted-foreground">
          Signing out
        </span>
      ) : (
        <div className="flex min-w-0 flex-col items-center justify-start gap-[var(--app-form-related-gap)] text-center type-footnote">
          <span className="text-muted-foreground">Can&apos;t get in?</span>
          <div className="flex min-h-11 flex-wrap items-start justify-center gap-x-2 gap-y-0">
            {showVaultKeyAlternative ? (
              <Button
                variant="link"
                size="sm"
                showRipple={false}
                className={VAULT_ESCAPE_LINK_CLASS}
                data-testid="vault-use-passphrase-instead"
                onPointerUp={(event) => {
                  event.preventDefault();
                  switchUnlockMethod();
                  setUnlockWithPassphraseFallback(true);
                }}
                onClick={(event) => {
                  event.preventDefault();
                  switchUnlockMethod();
                  setUnlockWithPassphraseFallback(true);
                }}
                disabled={isSigningOut}
              >
                Password
              </Button>
            ) : null}
            {showVaultKeyAlternative && showPasskeyFallbackAlternative ? (
              <span aria-hidden="true" className="leading-5 text-muted-foreground/50">·</span>
            ) : null}
            {showPasskeyFallbackAlternative ? (
              <Button
                variant="link"
                size="sm"
                showRipple={false}
                className={VAULT_ESCAPE_LINK_CLASS}
                data-testid="vault-use-passkey-escape"
                onPointerUp={(event) => handlePasskeyEscapePointerUp(event, false)}
                onClick={(event) => handlePasskeyEscapeClick(event, false)}
                disabled={isSigningOut}
              >
                {compactGeneratedUnlockLabel}
              </Button>
            ) : null}
            {hasUnlockMethodAlternative && hasUnlockRecoveryAlternative ? (
              <span aria-hidden="true" className="leading-5 text-muted-foreground/50">·</span>
            ) : null}
            {recoveryKeyEscapeAction}
            {(hasUnlockMethodAlternative || hasUnlockRecoveryAlternative) && signOutAction ? (
              <span aria-hidden="true" className="leading-5 text-muted-foreground/50">·</span>
            ) : null}
            {signOutAction}
          </div>
        </div>
      )}
    </div>
  ) : onSignOut ? signOutEscapeSection : null;
  const recoveryStepHasPasskeyAlternative =
    Boolean(availableGeneratedMethod && !webPasskeyUnsupported);
  const recoverySecondaryActions = (
    <div
      data-testid="vault-recovery-escape-group"
      className="mx-auto w-full max-w-[21rem] pt-[var(--app-form-section-gap)] text-center"
    >
      {isSigningOut ? (
        <span className="flex h-11 items-center justify-center type-footnote font-semibold text-muted-foreground">
          Signing out
        </span>
      ) : (
        <div className="flex min-w-0 flex-col items-center justify-start gap-[var(--app-form-related-gap)] text-center type-footnote">
          <span className="text-muted-foreground">Can&apos;t get in?</span>
          <div className="flex min-h-11 flex-wrap items-start justify-center gap-x-2 gap-y-0">
            <Button
              variant="link"
              size="sm"
              showRipple={false}
              className={VAULT_ESCAPE_LINK_CLASS}
              data-testid="vault-recovery-use-passphrase"
              onPointerUp={(event) => {
                event.preventDefault();
                switchUnlockMethod();
                setUnlockWithPassphraseFallback(true);
                setStep("unlock");
              }}
              onClick={(event) => {
                event.preventDefault();
                switchUnlockMethod();
                setUnlockWithPassphraseFallback(true);
                setStep("unlock");
              }}
              disabled={isSigningOut}
            >
              Password
            </Button>
            {recoveryStepHasPasskeyAlternative ? (
              <>
                <span aria-hidden="true" className="leading-5 text-muted-foreground/50">·</span>
                <Button
                  variant="link"
                  size="sm"
                  showRipple={false}
                  className={VAULT_ESCAPE_LINK_CLASS}
                  data-testid="vault-recovery-use-passkey"
                  onPointerUp={(event) => handlePasskeyEscapePointerUp(event, true)}
                  onClick={(event) => handlePasskeyEscapeClick(event, true)}
                  disabled={isSigningOut}
                >
                  {compactGeneratedUnlockLabel}
                </Button>
              </>
            ) : null}
            {onSignOut ? (
              <>
                <span aria-hidden="true" className="leading-5 text-muted-foreground/50">·</span>
                {signOutAction}
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );

  const handleEnableQuickUnlock = async () => {
    if (!pendingUnlockKey || !recommendedQuickMethod || pendingUnlockOwnerRef.current !== ownerId) return;
    const attempt = beginAttempt();
    if (!attempt) return;
    setIsUnlocking(true);
    try {
      const result = await VaultMethodService.switchMethod({
        userId: ownerId,
        currentVaultKey: pendingUnlockKey,
        displayName: user.displayName || user.email || "Hussh User",
        targetMethod: recommendedQuickMethod,
        signal: attempt.controller.signal,
        requestId: attempt.requestId,
      });
      if (!isCurrentAttempt(attempt)) return;
      setVaultMode(result.method);
      const finalized = await finalizeUnlock(pendingUnlockKey, attempt);
      if (!finalized) return;
      toast.success(
        result.method === "generated_default_web_prf" ||
        result.method === "generated_default_native_passkey_prf"
          ? "Passkey unlock enabled."
          : "Biometric unlock enabled.",
      );
    } catch (err: any) {
      if (!isCurrentAttempt(attempt)) return;
      if (isWebAuthnCancellationError(err)) {
        setError("Quick unlock setup was cancelled. Your password still works.");
      } else {
        console.error("Quick unlock enable failed:", err);
        toast.error(err?.message || "Couldn't enable quick unlock right now.");
      }
    } finally {
      finishAttempt(attempt);
    }
  };

  const handleSkipQuickUnlock = async () => {
    if (!pendingUnlockKey || pendingUnlockOwnerRef.current !== ownerId) return;
    switchUnlockMethod();
    const attempt = beginAttempt();
    if (!attempt) return;
    setIsUnlocking(true);
    try {
      if (recommendedQuickMethod) {
        try {
          await VaultMethodPromptLocalService.dismiss(ownerId, recommendedQuickMethod, currentRpId);
        } catch (dismissError) {
          console.warn("[VaultFlow] Failed to persist quick-unlock dismissal:", dismissError);
        }
      }
      await finalizeUnlock(pendingUnlockKey, attempt);
    } finally {
      finishAttempt(attempt);
    }
  };

  const handleDownloadRecoveryKey = async () => {
    const content = `Hussh Recovery Key\n\n${recoveryKey}\n\nStore this file securely. This is the ONLY way to recover your vault if you lose your vault credentials.`;
    await downloadTextFile(content, "hushh-recovery-key.txt");
  };

  const handleNativeVaultGateEdit = useCallback((event: NativeVaultGateEdit) => {
    if (!isValidatedAuthSessionOwnerCurrent({ userId: ownerId, generation: ownerBrowserGeneration }) ||
        currentUserIdRef.current !== ownerId || signOutRequestedRef.current) return;
    setPassphrase(event.password);
    setConfirmPassphrase(event.confirmation);
    setRecoveryKeyInput(event.recoveryKeyInput.toUpperCase());
    const passphraseIsComposing = event.composing && (event.step === "create" || event.step === "unlock");
    passphraseComposingRef.current = passphraseIsComposing;
    confirmPassphraseComposingRef.current = passphraseIsComposing && event.step === "create";
    setPassphraseComposing(passphraseIsComposing);
    setConfirmPassphraseComposing(passphraseIsComposing && event.step === "create");
    setNativeGateEditRevision(event.editRevision);
  }, [ownerBrowserGeneration, ownerId]);

  const handleNativeVaultGateInterrupted = useCallback(() => {
    cancelAttempt();
    passphraseComposingRef.current = false;
    confirmPassphraseComposingRef.current = false;
    setPassphrase("");
    setConfirmPassphrase("");
    setRecoveryKeyInput("");
    setPassphraseComposing(false);
    setConfirmPassphraseComposing(false);
    setNativeGateEditRevision(0);
    setPendingUnlockKey(null);
    pendingUnlockOwnerRef.current = null;
    setIsUnlocking(false);
  }, [cancelAttempt]);
  const handleNativeVaultGatePhase = useCallback((phase: "preparing" | "active" | "fallback") => {
    if (phase === "preparing") setNativeGateEditRevision(0);
  }, []);

  const handleNativeVaultGateAction = useNativeWorkspaceEvent(async (event: NativeVaultGateAction) => {
    if (!isValidatedAuthSessionOwnerCurrent({ userId: ownerId, generation: ownerBrowserGeneration }) ||
        currentUserIdRef.current !== ownerId || signOutRequestedRef.current ||
        event.editRevision !== nativeGateEditRevision) return;
    switch (event.action) {
      case "primary":
        if (step === "create") await handleCreatePassphrase();
        else if (step === "unlock") await handleUnlockPassphrase();
        else if (step === "recovery" && recoveryKey) await handleRecoveryKeyContinue();
        else if (step === "recovery") await handleRecoveryKeySubmit();
        break;
      case "generated_unlock":
        if (step === "recovery") {
          switchUnlockMethod();
          setPassphrase("");
          setStep("unlock");
          if (availableGeneratedMethod) handleRetryGeneratedUnlock(availableGeneratedMethod);
        } else if (step === "unlock") {
          handleRetryGeneratedUnlock(availableGeneratedMethod ?? vaultMode);
        }
        break;
      case "recovery":
        if (step === "unlock") handleShowRecoveryKey();
        break;
      case "password":
        if (step === "recovery" && !recoveryKey) {
          switchUnlockMethod();
          setUnlockWithPassphraseFallback(true);
          setRecoveryKeyInput("");
          setStep("unlock");
        }
        break;
      case "sign_out":
        handleNativeVaultGateInterrupted();
        setRecoveryKey("");
        await handleConfirmSignOut();
        break;
      case "delete_lost_vault":
        handleNativeVaultGateInterrupted();
        setShowLostVaultDeletion(true);
        break;
      case "copy_recovery":
        await handleCopyRecoveryKey();
        break;
      case "download_recovery":
        await handleDownloadRecoveryKey();
        break;
      case "recovery_saved":
        if (step === "recovery" && recoveryKey) await handleRecoveryKeyContinue();
        break;
      case "enable_quick_unlock":
        if (step === "method") await handleEnableQuickUnlock();
        break;
      case "skip_quick_unlock":
        if (step === "method") await handleSkipQuickUnlock();
        break;
      case "toggle_quick_unlock":
        if (step === "create" && createQuickUnlockMethod && !isUnlocking) {
          setCreateWantsQuickUnlock(value => !value);
        }
        break;
    }
  });

  const nativeGateFields = useMemo<NativeVaultGateFields | null>(() => {
    if (!isHardGate || !["create", "unlock", "recovery"].includes(step)) return null;
    const generatedActionAvailable = step === "unlock"
      ? (hasActiveGeneratedWrapper && !unlockWithPassphraseFallback && !webPasskeyUnsupported) ||
        showPasskeyFallbackAlternative || hasActiveGeneratedWrapper && !!error
      : step === "recovery" && !recoveryKey && recoveryStepHasPasskeyAlternative;
    const recoveryContinueNeedsQuickUnlock = step === "recovery" && !!recoveryKey &&
      !!createQuickUnlockMethod && createWantsQuickUnlock;
    // Native-authenticator prompts and credential-creation gestures stay on
    // the existing React surface until their platform handoff has a native
    // operation owner of its own.
    if (generatedActionAvailable || recoveryContinueNeedsQuickUnlock) return null;
    const nativeStep = step === "recovery" && recoveryKey ? "recovery-disclosure" : step;
    const primaryLabel = step === "create" ? "Create password" :
      step === "recovery" && recoveryKey ? "I’ve saved my recovery key" : "Unlock";
    const primaryEnabled = step === "create" ? canCreatePassphrase :
      step === "unlock" ? shouldShowPassphraseUnlock && !isUnlocking && (!!passphrase || passwordAutofilled) && !passphraseComposing :
      step === "recovery" && recoveryKey ? !isUnlocking && !!passphrase && !passphraseComposing :
      step === "recovery" ? !isUnlocking && !!recoveryKeyInput : false;
    const showGeneratedUnlock = step === "unlock"
      ? (hasActiveGeneratedWrapper && !unlockWithPassphraseFallback && !webPasskeyUnsupported) || showPasskeyFallbackAlternative
      : step === "recovery" && !recoveryKey && recoveryStepHasPasskeyAlternative;
    const generatedLabel = step === "recovery" ? compactGeneratedUnlockLabel : generatedUnlockLabel;
    const generatedEnabled = step === "recovery"
      ? !isSigningOut && !!availableGeneratedMethod
      : !isUnlocking && !webPrfAutoPromptBlocked;
    const showDisclosure = step === "recovery" && !!recoveryKey;
    const fields: NativeVaultGateFields = {
      step: nativeStep as NativeVaultGateFields["step"],
      title: step === "create" ? VAULT_CREATE_TITLE : step === "unlock" ? VAULT_UNLOCK_TITLE :
        step === "recovery" && recoveryKey ? "Save your recovery key" : step === "recovery" ? "Enter recovery key" : "Enable quicker unlock?",
      description: step === "create" ? "This password keeps your private information locked. Only you can open it." : step === "unlock"
        ? shouldShowPassphraseUnlock ? "Enter your password." : "Confirm with your device."
        : step === "recovery" && recoveryKey ? "If you lose your password, this key is the only way back in. Save it somewhere safe and private. We can’t show it again."
        : step === "recovery" ? "Use this if your password is unavailable." : "Your password and recovery key still work.",
      password: step === "create" || step === "unlock" ? passphrase : "",
      confirmation: step === "create" ? confirmPassphrase : "",
      recoveryKeyInput: step === "recovery" && !recoveryKey ? recoveryKeyInput : "",
      recoveryKey,
      error: error ?? "",
      primaryLabel,
      primaryEnabled,
      busy: isUnlocking,
      busyLabel: step === "create" ? "Creating" : step === "method" ? "Enabling" : "Unlocking",
      showPasswordUnlock: step === "recovery" && !recoveryKey,
      showGeneratedUnlock,
      generatedUnlockLabel: generatedLabel,
      generatedUnlockEnabled: generatedEnabled,
      showRecoveryAction: step === "unlock",
      showSignOut: !!onSignOut && (step === "unlock" || step === "recovery" && !recoveryKey),
      signOutBusy: isSigningOut,
      showLostVaultDelete: !!onSignOut && (step === "unlock" || step === "recovery" && !recoveryKey),
      showCreateQuickUnlock: step === "create" && !!createQuickUnlockMethod,
      createWantsQuickUnlock,
      createQuickUnlockLabel,
      showCopy: showDisclosure,
      copied,
      showDownload: showDisclosure,
      showRecoverySaved: showDisclosure,
      savedLabel: step === "create" ? "I’ve saved my recovery key" : "I’ve saved my recovery key",
      quickMethodLabel: recommendedQuickMethod === "generated_default_web_prf" ||
        recommendedQuickMethod === "generated_default_native_passkey_prf" ? "Passkey" : biometricLabel,
      quickMethodBody: "Your password and recovery key still work.",
      quickMethodEnabled: step === "method" && !isUnlocking && !!pendingUnlockKey && !!recommendedQuickMethod,
      skipMethodLabel: "Not now, continue with password",
    };
    return fields;
  }, [availableGeneratedMethod, biometricLabel, canCreatePassphrase, compactGeneratedUnlockLabel, confirmPassphrase,
    copied, createQuickUnlockLabel, createQuickUnlockMethod, createWantsQuickUnlock, error, generatedUnlockLabel,
    hasActiveGeneratedWrapper, isHardGate, isSigningOut, isUnlocking, onSignOut, passphrase, passphraseComposing, passwordAutofilled,
    pendingUnlockKey, recoveryKey, recoveryKeyInput, recoveryStepHasPasskeyAlternative, recommendedQuickMethod,
    shouldShowPassphraseUnlock, showPasskeyFallbackAlternative, step, unlockWithPassphraseFallback,
    webPrfAutoPromptBlocked, webPasskeyUnsupported]);

  if (step === "checking") {
    if (error) {
      return (
        <Card variant="none" effect="fill">
          <div className="p-6 py-8 text-center">
            <div className="space-y-4">
              <div className="text-destructive mb-2">
                <Icon icon={AlertCircle} size={32} className="mx-auto" />
              </div>
              <p className="text-muted-foreground">{error}</p>
              <Button
                onClick={() => {
                  // A clean restart of the whole check, not a page reload:
                  // re-enter "checking" and re-run the effect from scratch
                  // rather than dragging a stale error/step across a retry.
                  setError(null);
                  setIsRestoringSession(false);
                  setCheckAttempt((attempt) => attempt + 1);
                }}
                variant="none"
                className="border border-input bg-background hover:bg-accent hover:text-accent-foreground"
              >
                Try again
              </Button>
              {signOutEscapeSection}
            </div>
          </div>
        </Card>
      );
    }

    return (
      <HushhLoader
        stage="vault"
        label={
          isRestoringSession
            ? "Restoring your session"
            : toInvestorLoading("VAULT")
        }
      />
    );
  }

  if (showLostVaultDeletion && onSignOut && (step === "unlock" || (step === "recovery" && !recoveryKey))) {
    return (
      <Suspense fallback={<HushhLoader label="Opening deletion options" />}>
        <LostVaultDeletePanel user={user} onBack={() => setShowLostVaultDeletion(false)} />
      </Suspense>
    );
  }

  return (
    <>
      {nativeGateFields ? <NativeVaultGate
        key={`${ownerId}:${ownerBrowserGeneration}`}
        fields={nativeGateFields}
        ownerIsCurrent={() => isValidatedAuthSessionOwnerCurrent({ userId: ownerId, generation: ownerBrowserGeneration }) &&
          currentUserIdRef.current === ownerId && !signOutRequestedRef.current}
        onEdit={handleNativeVaultGateEdit}
        onAction={handleNativeVaultGateAction}
        onInterrupted={handleNativeVaultGateInterrupted}
        onPhase={handleNativeVaultGatePhase}
      /> : null}
      <div
        data-vault-flow-content
        data-vault-flow-step={step}
        className={cn(
          "space-y-4 overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          setupPresentation || inlinePresentation
            ? "w-full overflow-visible px-0 py-0"
            : "max-h-[var(--vault-available-height,min(640px,calc(90svh-3rem-var(--kb-height,0px))))] overflow-y-auto px-5 pb-[max(1.5rem,env(safe-area-inset-bottom,0px))] pt-2 sm:px-7",
        )}
      >
          {step === "setup_required" && (
            <div className="mx-auto max-w-[21rem] space-y-4 text-center">
              <VaultFlowHeader
                user={user}
                icon={Lock}
                title="Finish setup first"
                description="This is the last step."
              />
              <p className="type-footnote leading-snug text-muted-foreground">
                Finish setting up, then come back here.
              </p>
            </div>
          )}
          {/* Create Passphrase */}
          {step === "create" && (
            <form
              data-vault-create-form
              className={cn(
                "space-y-4",
                setupPresentation
                  ? "w-full max-w-none"
                  : inlinePresentation
                    ? "mx-auto w-full max-w-[24rem]"
                    : "mx-auto max-w-[21rem]",
              )}
              onSubmit={handleCreatePassphraseSubmit}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || !(passphraseComposingRef.current || confirmPassphraseComposingRef.current ||
                    event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) return;
                // Let the IME handle Enter, but ignore an implicit form submit
                // from that same key event after compositionEnd has fired.
                suppressComposingSubmitRef.current = true;
                if (composingSubmitTimerRef.current !== null) clearTimeout(composingSubmitTimerRef.current);
                composingSubmitTimerRef.current = setTimeout(() => {
                  suppressComposingSubmitRef.current = false;
                  composingSubmitTimerRef.current = null;
                }, 0);
              }}
            >
              <VaultFlowHeader
                user={user}
                icon={Lock}
                title={VAULT_CREATE_TITLE}
                description="This password keeps your private information locked. Only you can open it."
                setupPresentation={setupPresentation}
              />
              <div className={VAULT_FIELD_STACK_CLASS}>
                <Label htmlFor="passphrase" className="type-footnote font-medium text-muted-foreground">
                  Password
                </Label>
                  <div
                    data-vault-password-field
                    className={cn(
                      VAULT_INPUT_SHELL_CLASS,
                      "border-black/10 dark:border-white/15",
                    )}
                  >
                    {setupPresentation
                      ? <Icon icon={Lock} size={18} className="shrink-0" />
                      : <AccentedKeyIcon size={18} className="shrink-0" />}
                    <Input
                      id="passphrase"
                      type={showPassphrase ? "text" : "password"}
                      placeholder="Create password"
                      value={passphrase}
                      onChange={(e) => {
                        const nextValue = e.target.value;
                        setPassphrase(nextValue);
                        if (!nextValue) setPasswordAutofilled(false);
                      }}
                      onInput={(e) => {
                        const nextValue = e.currentTarget.value;
                        if (nextValue !== passphrase) setPassphrase(nextValue);
                        if (nextValue) setPasswordAutofilled(true);
                        else setPasswordAutofilled(false);
                      }}
                      onCompositionStart={() => {
                        passphraseComposingRef.current = true;
                        setPassphraseComposing(true);
                      }}
                      onCompositionEnd={(event) => {
                        passphraseComposingRef.current = false;
                        setPassphrase(event.currentTarget.value);
                        setPassphraseComposing(false);
                      }}
                      autoFocus={!setupPresentation}
                      autoComplete="new-password"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      className={VAULT_INPUT_CONTROL_CLASS}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassphrase((prev) => !prev)}
                      className={VAULT_INPUT_VISIBILITY_CLASS}
                      aria-label={showPassphrase ? "Hide password" : "Show password"}
                      aria-pressed={showPassphrase}
                      title={showPassphrase ? "Hide password" : "Show password"}
                    >
                      {showPassphrase ? <ProfilePanePreviewOffIcon size={18} /> : <ProfilePanePreviewIcon size={18} />}
                    </button>
                  </div>
              </div>
              <div className={VAULT_FIELD_STACK_CLASS}>
                <Label htmlFor="confirm" className="type-footnote font-medium text-muted-foreground">
                  Confirm password
                </Label>
                  <div
                    data-vault-confirm-field
                    className={cn(
                      VAULT_INPUT_SHELL_CLASS,
                      "border-black/10 dark:border-white/15",
                    )}
                  >
                    {setupPresentation
                      ? <Icon icon={Lock} size={18} className="shrink-0" />
                      : <AccentedKeyIcon size={18} className="shrink-0" />}
                    <Input
                      id="confirm"
                      type={showConfirmPassphrase ? "text" : "password"}
                      placeholder="Confirm password"
                      value={confirmPassphrase}
                      onChange={(e) => setConfirmPassphrase(e.target.value)}
                      onCompositionStart={() => {
                        confirmPassphraseComposingRef.current = true;
                        setConfirmPassphraseComposing(true);
                      }}
                      onCompositionEnd={(event) => {
                        confirmPassphraseComposingRef.current = false;
                        setConfirmPassphrase(event.currentTarget.value);
                        setConfirmPassphraseComposing(false);
                      }}
                      autoComplete="new-password"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      className={VAULT_INPUT_CONTROL_CLASS}
                    />
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassphrase((prev) => !prev)}
                      className={VAULT_INPUT_VISIBILITY_CLASS}
                      aria-label={showConfirmPassphrase ? "Hide password" : "Show password"}
                      aria-pressed={showConfirmPassphrase}
                      title={showConfirmPassphrase ? "Hide password" : "Show password"}
                    >
                      {showConfirmPassphrase ? <ProfilePanePreviewOffIcon size={18} /> : <ProfilePanePreviewIcon size={18} />}
                    </button>
                  </div>
                {createPassphraseHelperText && (
                  <p className="text-xs font-medium text-destructive" role="status">
                    {createPassphraseHelperText}
                  </p>
                )}
              </div>
              <p data-vault-create-hint className="text-center type-footnote leading-snug text-muted-foreground">
                {setupPresentation
                  ? "At least 8 characters. Choose something only you know."
                  : "At least 8 characters. Only you know it."}
              </p>
              {createQuickUnlockMethod ? (
                // The whole of the screen this replaced. It asked one yes/no
                // question after the vault already existed, so the answer cost
                // a screen; asked here it costs a switch, and the vault is
                // created once with the answer already known.
                <label
                  data-vault-quick-unlock-option
                  htmlFor="vault-quick-unlock"
                  className="flex items-center gap-3 rounded-2xl border border-black/[0.08] bg-black/[0.025] px-4 py-3.5 text-left dark:border-white/[0.10] dark:bg-white/[0.04]"
                >
                  <Icon
                    icon={Fingerprint}
                    size={20}
                    className="shrink-0 text-[color:var(--app-accent)]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block type-subhead font-medium text-foreground">
                      Also unlock with {setupPresentation && isPasskeyQuickUnlock ? "a passkey" : createQuickUnlockLabel}
                    </span>
                    <span className="block type-footnote leading-snug text-muted-foreground">
                      Your password still works anytime.
                    </span>
                  </span>
                  <Switch
                    id="vault-quick-unlock"
                    checked={createWantsQuickUnlock}
                    onCheckedChange={setCreateWantsQuickUnlock}
                    disabled={isUnlocking}
                  />
                </label>
              ) : null}
              <Button
                data-vault-create-cta
                variant="none"
                effect="fill"
                size="default"
                fullWidth
                className="mt-1 h-12 rounded-full type-headline border-0 !bg-[var(--app-accent)] !text-[var(--app-accent-fg)] transition-[background-color,transform] duration-[var(--motion-duration-sm)] ease-[var(--motion-ease-standard)] hover:!bg-[var(--app-accent-hover)] motion-reduce:transition-none disabled:!opacity-100 disabled:!bg-black/[0.07] disabled:!text-black/42 disabled:!shadow-none dark:disabled:!bg-white/[0.11] dark:disabled:!text-white/48"
                type="submit"
                disabled={!canCreatePassphrase}
              >
                {isUnlocking ? (
                  <>
                    <Icon icon={Loader2} size="md" className="mr-2 animate-spin" /> Creating
                  </>
                ) : (
                  "Create password"
                )}
              </Button>
            </form>
          )}

          {/* Unlock Passphrase */}
          {step === "unlock" && (
            <div className="space-y-2.5">
              <VaultFlowHeader
                user={user}
                icon={shouldShowPassphraseUnlock ? Lock : vaultMode === "generated_default_native_biometric" ? Fingerprint : Key}
                identityFirst
                title={VAULT_UNLOCK_TITLE}
                description={
                  shouldShowPassphraseUnlock
                    ? "Enter your password."
                    : "Confirm with your device."
                }
              />
              {error ? (
                <Alert
                  role="alert"
                  className="rounded-[18px] border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] px-3.5 py-3 text-left"
                >
                  <Icon
                    icon={AlertCircle}
                    size="sm"
                    className="mt-0.5 text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-deep)]"
                  />
                  <AlertDescription className="type-footnote leading-snug text-foreground">
                    {error}
                  </AlertDescription>
                </Alert>
              ) : null}
              {shouldShowPassphraseUnlock && (
                <div className={VAULT_FIELD_STACK_CLASS}>
                  <div
                    className={cn(
                      VAULT_INPUT_SHELL_CLASS,
                      "border-black/10 dark:border-white/15",
                    )}
                  >
                    <AccentedKeyIcon size={18} className="shrink-0" />
                    <Input
                      ref={unlockPasswordRef}
                      id="unlock-passphrase"
                      type={showPassphrase ? "text" : "password"}
                      placeholder="Your password"
                      aria-label="Vault password"
                      value={passphrase}
                      onChange={(e) => {
                        const nextValue = e.target.value;
                        setPassphrase(nextValue);
                        if (!nextValue) setPasswordAutofilled(false);
                      }}
                      onInput={(e) => {
                        const nextValue = e.currentTarget.value;
                        if (nextValue !== passphrase) setPassphrase(nextValue);
                        if (nextValue) setPasswordAutofilled(true);
                        else setPasswordAutofilled(false);
                        if (!passphrase) moveCursorAfterPassword(e.currentTarget);
                      }}
                      onFocus={(event) => moveCursorAfterPassword(event.currentTarget)}
                      onCompositionStart={() => {
                        passphraseComposingRef.current = true;
                        setPassphraseComposing(true);
                      }}
                      onCompositionEnd={(event) => {
                        passphraseComposingRef.current = false;
                        setPassphrase(event.currentTarget.value);
                        setPassphraseComposing(false);
                      }}
                      onKeyDown={(event) => {
                        // The browser may hand over a filled password only now, before this key is typed.
                        if (!passphrase) moveCursorAfterPassword(event.currentTarget);
                        if (event.key !== "Enter" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                        event.preventDefault();
                        void handleUnlockPassphrase();
                      }}
                      onAnimationStart={(event) => {
                        if (event.animationName === "vault-password-autofilled") {
                          setPasswordAutofilled(true);
                          if (event.currentTarget.value) setPassphrase(event.currentTarget.value);
                          moveCursorAfterPassword(event.currentTarget);
                        } else if (event.animationName === "vault-password-autofill-cleared") {
                          setPasswordAutofilled(false);
                        }
                      }}
                      data-vault-password=""
                      // While the browser shows the dots but withholds the text, a cursor can only sit in front of them.
                      style={passwordAutofilled && !passphrase ? { caretColor: "transparent" } : undefined}
                      autoFocus
                      autoComplete="current-password"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      className={VAULT_INPUT_CONTROL_CLASS}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassphrase((prev) => !prev)}
                      className={VAULT_INPUT_VISIBILITY_CLASS}
                      aria-label={showPassphrase ? "Hide password" : "Show password"}
                      aria-pressed={showPassphrase}
                      title={showPassphrase ? "Hide password" : "Show password"}
                    >
                      {showPassphrase ? <ProfilePanePreviewOffIcon size={18} /> : <ProfilePanePreviewIcon size={18} />}
                    </button>
                  </div>
                </div>
              )}
              <div className="flex flex-col gap-[var(--app-form-section-gap)] pt-1">
                {shouldShowPassphraseUnlock && (
                  <Button
                    variant="none"
                    effect="fill"
                    size="default"
                    fullWidth
                    className="h-[50px] rounded-full type-headline border-0 !bg-[var(--app-accent)] !text-[var(--app-accent-fg)] transition-[background-color,opacity,transform] duration-[var(--motion-duration-sm)] ease-[var(--motion-ease-standard)] hover:!bg-[var(--app-accent-hover)] motion-reduce:transition-none disabled:!opacity-45 disabled:!bg-[var(--app-accent)] disabled:!text-[var(--app-accent-fg)] disabled:!shadow-none"
                    onClick={() => void handleUnlockPassphrase()}
                    disabled={isUnlocking || (!passphrase && !passwordAutofilled) || passphraseComposing}
                  >
                    {isUnlocking ? (
                      <>
                        <Icon icon={Loader2} size="sm" className="mr-2 animate-spin" /> Unlocking
                      </>
                    ) : (
                      "Unlock"
                    )}
                  </Button>
                )}

                {hasActiveGeneratedWrapper && !unlockWithPassphraseFallback && !webPasskeyUnsupported && (
                  <Button
                    variant="blue-gradient"
                    effect="fill"
                    size="lg"
                    fullWidth
                    className="min-h-12 rounded-full px-4 py-3 text-one-label font-semibold whitespace-normal"
                    onClick={() => handleRetryGeneratedUnlock()}
                    disabled={isUnlocking || webPrfAutoPromptBlocked}
                  >
                    {isUnlocking ? (
                      <span className="inline-flex items-center">
                        <Icon icon={Loader2} size="sm" className="mr-2 animate-spin" />
                        Unlocking with {generatedUnlockLabel}
                      </span>
                    ) : webPrfAutoPromptBlocked ? (
                      // Decision still pending: show a brief checking state
                      // rather than claiming we are already prompting.
                      <span className="inline-flex items-center">
                        <Icon icon={Loader2} size="sm" className="mr-2 animate-spin" />
                        Checking your device
                      </span>
                    ) : (
                      `Unlock with ${generatedUnlockLabel}`
                    )}
                  </Button>
                )}

                {unlockSecondaryActions || lostVaultDeleteEscape ? (
                  <div className="flex flex-col">
                    {unlockSecondaryActions}
                    {lostVaultDeleteEscape}
                  </div>
                ) : null}
              </div>
            </div>
          )}

          {/* Recovery Key Input */}
          {step === "recovery" && !recoveryKey && (
            <div className="space-y-2.5">
              <VaultFlowHeader
                user={user}
                icon={Key}
                title="Enter recovery key"
                description="Use this if your password is unavailable."
              />
              <div className={VAULT_FIELD_STACK_CLASS}>
                <Label htmlFor="recovery-key" className="text-xs font-medium sm:text-sm">Recovery Key</Label>
                <Input
                  id="recovery-key"
                  placeholder="HRK-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                  value={recoveryKeyInput}
                  onChange={(e) =>
                    setRecoveryKeyInput(e.target.value.toUpperCase())
                  }
                  spellCheck={false}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="characters"
                  className="min-h-14 h-auto px-4 py-2 font-mono text-one-body"
                />
              </div>
              <div className="flex flex-col gap-[var(--app-form-section-gap)] pt-2">
                <Button
                  variant="none"
                  effect="fill"
                  size="default"
                  fullWidth
                  className="min-h-12 h-auto whitespace-normal rounded-full py-2.5 type-headline border-0 !bg-[var(--app-accent)] !text-[var(--app-accent-fg)] transition-[background-color,transform] duration-[var(--motion-duration-sm)] ease-[var(--motion-ease-standard)] hover:!bg-[var(--app-accent-hover)] motion-reduce:transition-none disabled:!opacity-100 disabled:!bg-black/[0.07] disabled:!text-black/42 disabled:!shadow-none dark:disabled:!bg-white/[0.11] dark:disabled:!text-white/48"
                  onClick={handleRecoveryKeySubmit}
                  disabled={isUnlocking || !recoveryKeyInput}
                >
                  {isUnlocking ? (
                    <>
                      <Icon icon={Loader2} size="sm" className="mr-2 animate-spin" /> Unlocking
                    </>
                  ) : (
                    "Unlock"
                  )}
                </Button>
                <div className="flex flex-col">
                  {recoverySecondaryActions}
                  {lostVaultDeleteEscape}
                </div>
              </div>
            </div>
          )}

          {step === "method" && (
            <div className="space-y-4">
              <VaultFlowHeader
                user={user}
                icon={
                  recommendedQuickMethod === "generated_default_web_prf" ||
                  recommendedQuickMethod ===
                    "generated_default_native_passkey_prf"
                    ? Key
                    : Fingerprint
                }
                title="Enable quicker unlock?"
                description="Your password and recovery key still work."
              />

              {error ? (
                <Alert
                  role="alert"
                  className="rounded-[18px] border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] px-3.5 py-3 text-left"
                >
                  <Icon
                    icon={AlertCircle}
                    size="sm"
                    className="mt-0.5 text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-deep)]"
                  />
                  <AlertDescription className="type-footnote leading-snug text-foreground">
                    {error}
                  </AlertDescription>
                </Alert>
              ) : null}

              <div className="flex flex-col gap-3 pt-2">
                <Button
                  variant="blue-gradient"
                  effect="fill"
                  size="lg"
                  fullWidth
                  className="min-h-12 h-auto whitespace-normal rounded-full py-2.5 text-one-label font-semibold"
                  disabled={isUnlocking || !pendingUnlockKey || !recommendedQuickMethod}
                  onClick={() => { void handleEnableQuickUnlock(); }}
                >
                  {isUnlocking ? (
                    <>
                      <Icon icon={Loader2} size="md" className="mr-2 animate-spin" />
                      Enabling
                    </>
                  ) : (
                    `Enable ${
                      recommendedQuickMethod === "generated_default_web_prf" ||
                      recommendedQuickMethod === "generated_default_native_passkey_prf"
                        ? "Passkey"
                        : biometricLabel
                    }`
                  )}
                </Button>

                <Button
                  variant="none"
                  effect="fade"
                  size="lg"
                  fullWidth
                  className="min-h-12 h-auto whitespace-normal rounded-full border border-[color:var(--app-accent-border)] !bg-[color:var(--app-accent-tint)] px-4 py-2.5 text-center text-one-label font-medium !text-[color:var(--app-accent-deep)] transition-colors hover:!bg-[color:var(--app-accent-surface-strong)]"
                  disabled={isSigningOut || !pendingUnlockKey}
                  onClick={() => { void handleSkipQuickUnlock(); }}
                >
                  Not now, continue with password
                </Button>
              </div>
            </div>
          )}

          {/* Recovery Key Confirmation (New User) */}
          {step === "recovery" && recoveryKey ? (
            <div
              data-vault-recovery-key
              className={cn(
                setupPresentation
                  ? "w-full max-w-none"
                  : inlinePresentation
                    ? "mx-auto w-full max-w-[24rem] space-y-4"
                    : "mx-auto max-w-[21rem] space-y-4",
              )}
            >
              <VaultFlowHeader
                user={user}
                icon={Key}
                title="Save your recovery key"
                description="If you lose your password, this key is the only way back in."
              />

              {/* One plain line, no alert chrome: the warning is the content, not decoration.
                  It must still say the key cannot be shown again. */}
              <p data-vault-recovery-warning className="text-one-caption text-muted-foreground">
                Save it somewhere safe and private. We can’t show it again.
              </p>

              {!passphrase ? (
                <div className={VAULT_FIELD_STACK_CLASS}>
                  <Label htmlFor="recovery-disclosure-passphrase" className="type-footnote font-medium text-muted-foreground">
                    Password to finish opening
                  </Label>
                  <Input
                    id="recovery-disclosure-passphrase"
                    type="password"
                    value={passphrase}
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      setPassphrase(nextValue);
                      if (!nextValue) setPasswordAutofilled(false);
                    }}
                    onInput={(event) => {
                      const nextValue = event.currentTarget.value;
                      if (nextValue !== passphrase) setPassphrase(nextValue);
                    }}
                    onAnimationStart={(event) => {
                      if (event.animationName === "vault-password-autofilled") {
                        setPasswordAutofilled(true);
                        if (event.currentTarget.value) setPassphrase(event.currentTarget.value);
                      } else if (event.animationName === "vault-password-autofill-cleared") {
                        setPasswordAutofilled(false);
                      }
                    }}
                    data-vault-password=""
                    onCompositionStart={() => {
                      passphraseComposingRef.current = true;
                      setPassphraseComposing(true);
                    }}
                    onCompositionEnd={(event) => {
                      passphraseComposingRef.current = false;
                      setPassphrase(event.currentTarget.value);
                      setPassphraseComposing(false);
                    }}
                    autoComplete="current-password"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    disabled={isUnlocking}
                    className={VAULT_INPUT_CONTROL_CLASS}
                  />
                  <p className="type-footnote leading-snug text-muted-foreground">
                    Your password draft was cleared when the app was interrupted.
                  </p>
                </div>
              ) : null}

              <div data-vault-recovery-code className="rounded-[18px] border border-dashed border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] p-4">
                <code className="break-all font-mono text-one-body font-medium">
                  {recoveryKey}
                </code>
              </div>

              <div data-vault-recovery-actions className="grid grid-cols-2 gap-2">
                <Button
                  variant="none"
                  effect="fade"
                  size="default"
                  fullWidth
                  className={VAULT_ALTERNATIVE_BUTTON_CLASS}
                  onClick={handleCopyRecoveryKey}
                >
                  {copied ? (
                    <>
                      <Icon
                        icon={Check}
                        size="sm"
                        className="mr-2 text-green-500"
                      />
                      Copied!
                    </>
                  ) : (
                    <>
                      <Icon icon={Copy} size="sm" className="mr-2" />
                      Copy
                    </>
                  )}
                </Button>
                <Button
                  variant="none"
                  effect="fade"
                  size="default"
                  fullWidth
                  className={VAULT_ALTERNATIVE_BUTTON_CLASS}
                  onClick={() => { void handleDownloadRecoveryKey(); }}
                >
                  <Icon icon={Download} size="sm" className="mr-2" />
                  Download
                </Button>
              </div>

              {setupPresentation ? (
                <p className="text-center text-xs leading-[18px] text-muted-foreground">
                  Store it somewhere safe, separate from this device.
                </p>
              ) : null}

              <Button
                data-vault-recovery-cta
                variant="none"
                effect="fill"
                size="default"
                fullWidth
                className="h-12 rounded-full type-headline border-0 !bg-[var(--app-accent)] !text-[var(--app-accent-fg)] transition-[background-color,transform] duration-[var(--motion-duration-sm)] ease-[var(--motion-ease-standard)] hover:!bg-[var(--app-accent-hover)] motion-reduce:transition-none disabled:!opacity-100 disabled:!bg-black/[0.07] disabled:!text-black/42 disabled:!shadow-none dark:disabled:!bg-white/[0.11] dark:disabled:!text-white/48"
                onClick={handleRecoveryKeyContinue}
                disabled={isUnlocking || !passphrase || passphraseComposing}
              >
                {isUnlocking ? "Opening" : "I’ve saved my recovery key"}
                {setupPresentation && !isUnlocking ? <Icon icon={ArrowRight} size="sm" className="ml-2" aria-hidden="true" /> : null}
              </Button>
            </div>
          ) : null}
      </div>
    </>
  );
}
