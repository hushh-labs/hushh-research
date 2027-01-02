"use client";

import { cn } from "@/lib/utils";
import { getProvider } from "@/components/profile/provider-identity";
import { browser, info, mail, person, phone, signsIn, signOut as signOutIcon } from "@/components/one-ui/account-setup/icons";
import { TrustedDeviceConfirmation } from "@/components/profile/trusted-devices-page";
import type { TrustedDevicesModel } from "@/components/profile/use-trusted-devices-model";
import { Screen } from "@/components/one-ui/account-setup/Screen";
import { Key } from "@/components/one-ui/account-setup/Key";
import s from "@/components/one-ui/account-setup/account-setup.module.css";
import { useCallback, useEffect, useState } from "react";
import type { User } from "firebase/auth";
import { useRouter } from "next/navigation";
import { FullscreenFlowShell } from "@/components/app-ui/fullscreen-flow-shell";
import { Button } from "@hushh/morphy/ui/button";
import { LostVaultDeletePanel } from "@/components/vault/lost-vault-delete-panel";

import { useTrustedDevicesModel } from "@/components/profile/use-trusted-devices-model";
import { snapshotValidatedAuthSessionPrincipal, isValidatedAuthSessionOwnerCurrent, getAuthSessionGeneration } from "@/lib/auth/session-owner";
import { phoneRecoveryReviewRoute } from "@/lib/auth/phone-recovery-route";
import { withDeadline } from "@/lib/utils/with-deadline";
import { PostAuthRouteService } from "@/lib/services/post-auth-route-service";
import { PhoneRecoveryService, type PhoneRecoveryContinuation } from "@/lib/services/phone-recovery-service";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";

type Props = {
  user: User; continuationId: string;
  signOut: (options: { redirectTo: string; expectedUserId?: string }) => Promise<void>;
};
export function PhoneRecoveryReview(props: Props) {
  return <PhoneRecoveryJourney key={`${props.user.uid}:${getAuthSessionGeneration()}:${props.continuationId}`} {...props} />;
}
function PhoneRecoveryJourney({ user: activeUser, continuationId, signOut }: Props) {
  const [user] = useState(activeUser);
  const router = useRouter();
  const [owner] = useState(() => snapshotValidatedAuthSessionPrincipal());
  const current = useCallback(() => Boolean(owner && owner.firebaseUid === user.uid && isValidatedAuthSessionOwnerCurrent(owner)), [owner, user.uid]);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<PhoneRecoveryContinuation | null>(null);
  const [error, setError] = useState("");
  const [reviewingDeletion, setReviewingDeletion] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const devices = useTrustedDevicesModel(owner?.ownerId ?? null, result?.state === "ready" && result.action === "revoke", continuationId);
  useEffect(() => {
    const controller = new AbortController();
    setResult(null); setError(""); setReviewingDeletion(false);
    void PhoneRecoveryService.read(user, continuationId, current, controller.signal)
      .then(value => { if (current() && !controller.signal.aborted) setResult(value); })
      .catch(() => { if (current() && !controller.signal.aborted) setError("Couldn’t check this request. Try again."); });
    return () => controller.abort();
  }, [user, continuationId, revision, current]);
  const cancel = useCallback(() => {
    if (blocked || devices.busy || devices.pruningWeb || devices.confirmation || devices.pruneWebConfirmOpen || signingOut) return true;
    if (reviewingDeletion) { setReviewingDeletion(false); return true; }
    router.replace(ROUTES.PHONE_MANDATE); return true;
  }, [blocked, devices.busy, devices.pruningWeb, devices.confirmation, devices.pruneWebConfirmOpen, reviewingDeletion, router, signingOut]);
  useBackLayer(ROUTES.PHONE_MANDATE, reviewingDeletion ? 3 : 2, cancel);
  const continueRecovery = async () => {
    if (!current() || signingOut) return;
    setSigningOut(true); setError("");
    try {
      const idToken = await withDeadline(user.getIdToken(), Date.now() + 8_000);
      if (!current()) return;
      const next = await withDeadline(PostAuthRouteService.resolveAfterLogin({ userId: owner!.ownerId, idToken,
        phoneNumber: user.phoneNumber }), Date.now() + 30_000);
      if (current()) router.replace(next);
    } catch { if (current()) { setSigningOut(false); setError("Couldn’t continue. Try again."); } }
  };
  const choosePreviousAccount = async () => {
    if (!current() || signingOut) return;
    setSigningOut(true); setError("");
    try { await signOut({ expectedUserId: owner!.ownerId, redirectTo: `${ROUTES.LOGIN}?redirect=${encodeURIComponent(phoneRecoveryReviewRoute(continuationId))}` }); }
    catch { if (current()) { setSigningOut(false); setError("Couldn’t open sign-in. Try again."); } }
  };
  const shell = (content: React.ReactNode) => (
    <div className={s.scroll}>{content}</div>
  );
  const failure = error && (
    <div role="alert" className="text-center">
      {error} <button type="button" className={s.plain} disabled={signingOut}
        onClick={() => setRevision(value => value + 1)}>Try again</button>
    </div>
  );
  if (result?.state === "awaiting_previous_sign_in") {
    return shell(
      <Screen first="Sign in to your previous" word="account" back={cancel} backDisabled={signingOut}
        sub="Use the Google or Apple account linked to that number."
        action={<Key tone="black" disabled={signingOut} onClick={() => void choosePreviousAccount()}>Choose account</Key>}>
        {failure}
        <div className={s.low}>
          <div className={s.mid}>
            <p className={cn(s.t, s.who)}>{info}Can’t sign in?</p>
            <p className={s.b}>Verify the number here for other options.</p>
          </div>
          <Key tone="gold" bare disabled={signingOut} onClick={cancel}>Verify the number here</Key>
        </div>
      </Screen>
    );
  }
  if (result?.state === "ready" && !reviewingDeletion) {
    const email = user.email?.includes("@")
      ? user.email.replace(/^(.).*(@.*)$/, "$1••$2")
      : undefined;
    const provider = getProvider(user);
    if (result.action === "recover") {
      return shell(
        <Screen first="Account" word="recovered" sub="You’re back in your previous account."
          back={cancel} backDisabled={signingOut}
          action={<Key tone="black" disabled={signingOut} onClick={() => void continueRecovery()}>Continue to your account</Key>}>
          <div className={s.rows}>
            <div>{phone}<span className={cn(s.s, s.label)}>Phone</span><span className={s.t}>{result.phone_hint}</span></div>
            {email && <div>{mail}<span className={cn(s.s, s.label)}>Email</span><span className={s.t}>{email}</span></div>}
            {provider.id !== "unknown" && <div>{signsIn}<span className={cn(s.s, s.label)}>Signs in with</span><span className={s.t}>{provider.name}</span></div>}
          </div>
          {failure}
        </Screen>
      );
    }
    if (result.action === "revoke") {
      return shell(
        <PreviousLogins devices={devices} email={email} onBack={cancel}
          onContinue={() => void continueRecovery()} signingOut={signingOut}>
          {failure}
        </PreviousLogins>
      );
    }
  }
  return <FullscreenFlowShell width="narrow" className="min-h-dvh px-5 py-8">
    <div className="mx-auto w-full max-w-md space-y-5">
      <Button variant="none" disabled={blocked || devices.busy || signingOut} onClick={cancel}>Back</Button>
      {error ? <div role="alert" className="space-y-3"><p>{error}</p><Button onClick={() => setRevision(value => value + 1)}>Try again</Button></div> : null}
      {!result && !error ? <p role="status">Checking your account</p> : null}
      {result?.state === "expired" || result?.state === "stale" ? <>
        <h1 className="text-2xl font-semibold">This request has ended</h1><p>Go back and start again.</p>
      </> : result?.state === "ready" ? <>
        {reviewingDeletion ? <LostVaultDeletePanel user={user} continuationId={continuationId} onBack={() => setReviewingDeletion(false)} onNavigationGuardChange={setBlocked} /> : <>
          <h1 className="text-2xl font-semibold">Delete old account</h1>
          <p>{result.phone_hint}</p>
          <p>Review what will be removed before you confirm.</p>
          <Button variant="destructive" onClick={() => setReviewingDeletion(true)}>Review deletion</Button>
        </>}
      </> : null}
    </div>
  </FullscreenFlowShell>;
}

function PreviousLogins({ devices, email, onBack, onContinue, signingOut, children }: {
  devices: TrustedDevicesModel;
  email?: string;
  onBack: () => void;
  onContinue: () => void;
  signingOut: boolean;
  children: React.ReactNode;
}) {
  const sessions = devices.devices.filter(device => device.status === "active" ||
    devices.pendingPodRevocations.includes(device.device_id));
  const otherBrowsers = sessions.filter(device => device.platform === "web" &&
    device.device_id !== devices.currentBrowserDeviceId);
  const busy = devices.busy || devices.pruningWeb || devices.loading || devices.refreshing || signingOut;
  const locked = busy || devices.uncertain || Boolean(devices.error);
  const prune = (
    <Key tone={otherBrowsers.length && !locked ? "black" : "pale"} bare
      disabled={locked || !otherBrowsers.length} onClick={devices.openPruneWebConfirm}>
      {devices.pruningWeb ? "Signing out…" : "Sign out other browsers"}
    </Key>
  );
  return (
    <Screen first="Review previous" word="logins" back={onBack} backDisabled={busy}
      sub={<>Devices signed in to your previous account.
        {email && <span className={cn(s.t, s.who)}>{person}<span>{email}</span></span>}</>}
      action={devices.revocationConfirmed
        ? <Key tone="black" disabled={locked} onClick={onContinue}>Continue to your account</Key>
        : prune}>
      <div className={s.g}>
        <div className={cn(s.above, s.b)}>
          <span className={s.t}>Trusted devices</span>
          <span role="status">{devices.loading ? "Checking…" : `${sessions.length} signed in`}</span>
        </div>
        <div className={s.rows}>
          {sessions.map(device => {
            const isHere = device.device_id === devices.currentBrowserDeviceId;
            const pending = devices.pendingPodRevocations.includes(device.device_id);
            return (
              <div className={s.tall} key={device.device_id}>
                {device.platform === "web" ? browser : phone}
                <span className={s.w}>
                  <span className={s.t}>{device.device_name}</span>
                  <span className={s.b}>{pending ? "Removal pending" : isHere ? "Current browser" : device.platform}</span>
                </span>
                <button type="button" className={cn(s.tool, s.in)} disabled={locked}
                  aria-label={`Unlink ${device.device_name}`} onClick={() => devices.choose(device.device_id)}>
                  {signOutIcon}
                </button>
              </div>
            );
          })}
          {!devices.loading && !devices.error && !sessions.length && <p className={s.empty}>No devices are signed in.</p>}
        </div>
      </div>
      {devices.pruneNotice && <p role="status">{devices.pruneNotice}</p>}
      {devices.revocationConfirmed && <>
        <p role="status">Selected device unlinked.</p>
        {otherBrowsers.length > 0 && prune}
      </>}
      {devices.error && <div role="alert">{devices.error}
        {devices.cancellableVerification && <button className={s.plain} disabled={busy}
          onClick={() => void devices.cancel()}>Cancel unfinished verification</button>}
      </div>}
      <button className={s.plain} disabled={busy || devices.refreshing} onClick={() => void devices.refresh()}>
        Refresh devices
      </button>
      {children}
      <TrustedDeviceConfirmation model={devices} />
    </Screen>
  );
}
