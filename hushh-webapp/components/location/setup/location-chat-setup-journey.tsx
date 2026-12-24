"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { useRouter } from "next/navigation";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import {
  advanceLocationChatSetup, getLocationChatSetupPhase, locationChatSetupReturnUrl,
} from "@/lib/agent/location-chat-setup-handoff";
import { useAuth } from "@/lib/firebase/auth-context";
import {
  getLocationAccountSettings,
  LocationAccountSettingsResource,
  updateLocationAccountSettings,
} from "@/lib/location/account-settings";
import { LOCATION_SHARING_CONSENT_VERSION } from "@/lib/location/setup-progress";
import { Button } from "@hushh/morphy/ui/button";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import { ROUTES } from "@/lib/navigation/routes";
import { useVault } from "@/lib/vault/vault-context";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type LocationChatSetupIntroProps = { complete: () => Promise<void>; cancel: () => Promise<void> };
export function LocationChatSetupJourney({ handoffId, Intro }: {
  handoffId: string;
  Intro: ComponentType<LocationChatSetupIntroProps>;
}) {
  const router = useRouter();
  const { userId, loading } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const vaultEpoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const scope = useMemo(() => userId && isVaultUnlocked && vaultKey && vaultOwnerToken
    ? { ownerId: userId, vaultKey, vaultEpoch, handoffId } : null,
  [userId, isVaultUnlocked, vaultKey, vaultOwnerToken, vaultEpoch, handoffId]);
  const current = useRef(scope);
  useLayoutEffect(() => {
    current.current = scope;
    return () => { current.current = null; };
  }, [scope]);
  const [loaded, setLoaded] = useState<typeof scope>(null);
  const [retry, setRetry] = useState<typeof scope>(null);
  useEffect(() => {
    let mounted = true;
    if (scope) void getLocationChatSetupPhase(scope).then((phase) => {
      if (!mounted || current.current !== scope) return;
      if (phase === "intro") setLoaded(scope);
      else router.replace(phase ? locationChatSetupReturnUrl(handoffId) : ROUTES.HOME);
    });
    else if (!loading && !userId) router.replace(ROUTES.HOME);
    return () => { mounted = false; };
  }, [scope, handoffId, router, loading, userId]);

  async function finish(outcome: "cancelled" | "completed") {
    if (!scope || current.current !== scope) return;
    const saved = await advanceLocationChatSetup(scope, outcome);
    if (current.current === scope) router.replace(saved ? locationChatSetupReturnUrl(handoffId) : ROUTES.HOME);
  }
  const cancel = () => finish("cancelled");

  async function settleCanonicalOnboarding() {
    if (!scope || !vaultOwnerToken || current.current !== scope) return false;
    await bootstrapCurrentUserLocationRecipientKey({
      userId: scope.ownerId,
      vaultOwnerToken,
      vaultKey: scope.vaultKey,
    });
    if (current.current !== scope) return false;
    const existing = await getLocationAccountSettings(vaultOwnerToken);
    if (current.current !== scope) return false;
    if (existing.user_id && existing.user_id !== scope.ownerId) return false;
    const settings = existing.sharing_state === "on" && existing.sharing_consent_version === LOCATION_SHARING_CONSENT_VERSION && existing.sharing_consent_accepted_at
      ? existing
      : (await updateLocationAccountSettings(vaultOwnerToken, {
          sharingState: "on",
          consentVersion: LOCATION_SHARING_CONSENT_VERSION,
        })).settings;
    if (current.current !== scope) return false;
    if (settings.user_id && settings.user_id !== scope.ownerId) return false;
    LocationAccountSettingsResource.write(scope.ownerId, settings);
    return settings.sharing_state === "on" &&
      settings.sharing_consent_version === LOCATION_SHARING_CONSENT_VERSION &&
      Boolean(settings.sharing_consent_accepted_at);
  }
  async function finishIntro() {
    if (!scope || current.current !== scope) return;
    try {
      if (await settleCanonicalOnboarding()) return finish("completed");
    } catch { /* Offer retry below when the server cannot verify sharing setup. */ }
    if (current.current === scope) setRetry(scope);
  }

  if (!loading && !scope) return <div className="space-y-3 p-4">
    <p role="status">Unlock your vault to continue Location setup.</p>
    <Button onClick={() => router.replace(locationChatSetupReturnUrl(handoffId))}>Return to Chat</Button>
  </div>;
  if (retry && retry === scope) return <div className="space-y-3 p-4">
    <p role="status">Location couldn’t verify your sharing setup.</p>
    <Button onClick={() => { setRetry(null); void finishIntro(); }}>Try again</Button>
    <Button variant="plain" onClick={() => void cancel()}>Return to Chat</Button>
  </div>;
  if (!scope || loaded !== scope) return <HushhLoader variant="page" label="Opening Location setup…" />;
  return <Intro complete={finishIntro} cancel={cancel} />;
}
