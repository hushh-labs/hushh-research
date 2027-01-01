"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Loader2 } from "@/components/icons";
import { DevicesProfileIcon, SecurityProfileIcon } from "@/components/icons/agents";

import { NativeRouteMarker } from "@/components/app-ui/native-route-marker";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { useSessionHydration } from "@/lib/auth/use-session-hydration";
import { useSessionChromeSuppression } from "@/lib/auth/use-session-chrome-suppression";
import {
  DEVICE_PREREQUISITE_STEPS,
  devicePrerequisiteCallback,
  deviceSignInHref,
  useDeviceAuthorizationReadiness,
} from "@/lib/trusted-device/authorization-readiness";
import {
  defaultDesktopDeviceName,
  UPDATE_AGENT_FIRST,
} from "@/lib/trusted-device/desktop-platform";
import { ROUTES } from "@/lib/navigation/routes";
import { ApiService } from "@/lib/services/api-service";
import { assignWindowLocation } from "@/lib/utils/browser-navigation";
import { buildTrustedDevicePasskeyHandoff } from "@/lib/vault/trusted-device-passkey-handoff";
import { resolvePasskeyEnvironment } from "@/lib/vault/passkey-rp";

// Anchored at the top, so the card does not move when its text changes.
const PAGE_CLASS = "mx-auto w-full max-w-xl px-6 pb-12 pt-[18vh]";

function requiredParam(
  params: { get(name: string): string | null },
  name: string,
): string {
  return (params.get(name) || "").trim();
}

function trustedDeviceEnvironment(
  hostname: string,
): "dev" | "uat" | "production" {
  return resolvePasskeyEnvironment(hostname) ?? "uat";
}

function authorizationErrorMessage(payload: unknown): string {
  const code =
    typeof payload === "object" && payload !== null && "detail" in payload
      ? (payload as { detail?: { code?: unknown } }).detail?.code
      : undefined;
  if (code === "TRUSTED_DEVICE_DISABLED") {
    return "Device approval is not available right now.";
  }
  if (code === "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM") return UPDATE_AGENT_FIRST;
  return "We couldn’t approve this device. Try again.";
}

export default function TrustedDeviceAuthorizePage() {
  const searchParams = useSearchParams();
  const { user, loading, sessionVerificationRequired } = useAuth();
  // Sign-in can settle before this page hydrates; keep its first text the same.
  const hydrating = useSessionHydration();
  const readiness = useDeviceAuthorizationReadiness(
    user?.uid ?? null,
    loading || hydrating,
    sessionVerificationRequired,
  );
  const returnedAttempt = useRef<string | null>(null);
  useSessionChromeSuppression(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const request = useMemo(
    () => ({
      redirect_uri: requiredParam(searchParams, "redirect_uri"),
      code_challenge: requiredParam(searchParams, "code_challenge"),
      code_challenge_method:
        requiredParam(searchParams, "code_challenge_method") || "S256",
      device_public_key: requiredParam(searchParams, "device_public_key"),
      device_name: requiredParam(searchParams, "device_name"),
      platform: requiredParam(searchParams, "platform") || "macos",
      state: requiredParam(searchParams, "state"),
      replaces_device_id:
        requiredParam(searchParams, "replaces_device_id") || undefined,
      vault_handoff_public_key:
        requiredParam(searchParams, "vault_handoff_public_key") || undefined,
    }),
    [searchParams],
  );
  const complete = [
    request.redirect_uri,
    request.code_challenge,
    request.code_challenge_method,
    request.device_public_key,
    request.device_name,
    request.platform,
    request.state,
  ].every(Boolean);

  const prerequisite =
    readiness === "checking" || readiness === "unavailable" || readiness === "ready"
      ? null
      : readiness;

  useEffect(() => {
    // Signing in resolves here, so the computer keeps waiting for that one step.
    if (!complete || !prerequisite || prerequisite === "login_required") return;
    const callback = devicePrerequisiteCallback(
      request.redirect_uri,
      request.state,
      prerequisite === "phone_required" ? "account_setup_required" : prerequisite,
    );
    if (!callback || returnedAttempt.current === callback) return;
    returnedAttempt.current = callback;
    assignWindowLocation(callback);
  }, [complete, prerequisite, request.redirect_uri, request.state]);

  if (readiness !== "ready") {
    const incomplete = !complete && prerequisite === "login_required";
    const step =
      prerequisite && !incomplete ? DEVICE_PREREQUISITE_STEPS[prerequisite] : null;
    const href =
      prerequisite === "login_required" ? deviceSignInHref(request) : step?.href;
    return (
      <main className={PAGE_CLASS}>
        <section
          className="w-full rounded-3xl border bg-card p-8 shadow-sm"
          role="status"
        >
          <h1 className="text-2xl font-semibold tracking-tight">
            {step
              ? step.title
              : incomplete
                ? "This approval link is incomplete"
                : readiness === "checking"
                  ? "Checking your account"
                  : "Couldn’t verify your account"}
          </h1>
          <p className="mt-3 text-sm leading-6 text-muted-foreground">
            {step
              ? step.message
              : incomplete
                ? "Return to Puppy One and try connecting again."
                : readiness === "checking"
                  ? "Checking sign-in and account setup."
                  : "No device was approved. Return to Puppy One and try again."}
          </p>
          {step ? (
            <Button asChild className="mt-7 min-h-11 w-full">
              <a href={href}>{step.action}</a>
            </Button>
          ) : null}
        </section>
      </main>
    );
  }

  async function approve() {
    if (!user || readiness !== "ready" || !complete || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const response = await ApiService.authorizeTrustedDevice(request);
      const payload = await response.json();
      if (!response.ok || typeof payload.redirect_url !== "string") {
        throw new Error(authorizationErrorMessage(payload));
      }
      const handoffPublicKey =
        typeof payload.vault_handoff_public_key === "string"
          ? payload.vault_handoff_public_key
          : "";
      if (handoffPublicKey) {
        try {
          const handoff = await buildTrustedDevicePasskeyHandoff({
            userId: user.uid,
            deviceId: String(payload.device_id || ""),
            state: request.state,
            authorizationId: String(payload.authorization_id || ""),
            expiresAt: Number(payload.expires_at || 0),
            recipientPublicKey: handoffPublicKey,
            hostname: window.location.hostname,
            environment: trustedDeviceEnvironment(window.location.hostname),
          });
          if (handoff) {
            const attachResponse =
              await ApiService.attachTrustedDeviceVaultHandoff(
                String(payload.authorization_id || ""),
                handoff,
              );
            if (!attachResponse.ok) {
              throw new Error("The passkey handoff could not be attached.");
            }
          }
        } catch (passkeyError) {
          // A missing, canceled, unavailable, or RP-incompatible passkey is a
          // safe fallback condition. Hermes continues with its native masked
          // passphrase prompt; no vault material was transferred.
          console.info(
            "[trusted-device] Existing passkey was not used; continuing with native enrollment.",
            passkeyError instanceof DOMException
              ? passkeyError.name
              : "unavailable",
          );
        }
      }
      assignWindowLocation(payload.redirect_url);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Authorization failed.",
      );
      setSubmitting(false);
    }
  }

  return (
    <main className={PAGE_CLASS}>
      <NativeRouteMarker
        routeId={ROUTES.PROFILE_SECURITY_DEVICE_AUTHORIZE}
        marker="native-route-profile"
        authState={user ? "authenticated" : "pending"}
        dataState="loaded"
      />
      <section className="w-full rounded-3xl border bg-card p-8 shadow-sm">
        <div className="mb-6 flex size-12 items-center justify-center">
          <DevicesProfileIcon className="size-10" aria-hidden />
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">
          Connect this Puppy One computer
        </h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Approve this computer to use One. Your password stays on{" "}
          {defaultDesktopDeviceName(request.platform)}.
        </p>

        <dl className="mt-6 space-y-2.5 rounded-2xl bg-muted/50 p-4 text-sm">
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
            <dt className="text-muted-foreground">hussh account</dt>
            <dd className="min-w-0 max-w-full font-medium break-words">
              {user?.email || "Sign in required"}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
            <dt className="text-muted-foreground">Device</dt>
            <dd className="min-w-0 max-w-full font-medium break-words">
              {request.device_name || "Unknown device"}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
            <dt className="text-muted-foreground">Access</dt>
            <dd className="text-right font-medium">
              Trusted until you revoke it
            </dd>
          </div>
        </dl>

        <div className="mt-6 flex items-start gap-3 text-sm text-muted-foreground">
          <SecurityProfileIcon
            className="mt-0.5 size-4 shrink-0"
            aria-hidden
          />
          <p>You can revoke it anytime in Profile &gt; Trusted devices.</p>
        </div>

        {error ? (
          <p className="mt-5 text-sm text-destructive">{error}</p>
        ) : null}
        {!complete ? (
          <p className="mt-5 text-sm text-destructive">
            This approval link is incomplete. Return to Puppy One and try again.
          </p>
        ) : null}

        <Button
          className="mt-7 w-full"
          disabled={!user || !complete || submitting}
          onClick={() => void approve()}
        >
          {submitting ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
          Approve device
        </Button>
      </section>
    </main>
  );
}
