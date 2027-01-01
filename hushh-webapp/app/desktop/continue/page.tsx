"use client";

import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";

import { PhoneVerificationFlow } from "@/components/auth/phone-verification-flow";
import { usePhoneRecoveryHandoff } from "@/components/auth/use-phone-recovery-handoff";
import { HostedDocumentPanel } from "@/components/consent/hosted-document-panel";
import { DesktopPageFrame } from "@/components/desktop/desktop-page-frame";
import { useAccountPhoneBinding } from "@/components/profile/use-account-phone-binding";
import { Button } from "@/components/ui/button";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { useAuth } from "@/hooks/use-auth";
import {
  desktopCallbackUrl,
  isDesktopAccount,
  readDesktopTaskRequest,
} from "@/lib/auth/desktop-sign-in";
import { useSessionChromeSuppression } from "@/lib/auth/use-session-chrome-suppression";
import { useSessionHydration } from "@/lib/auth/use-session-hydration";
import { DESKTOP_CONTINUE_PATH, ROUTES } from "@/lib/navigation/routes";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { assignWindowLocation } from "@/lib/utils/browser-navigation";
import { useVault } from "@/lib/vault/vault-context";

/** The same check as in Profile. The app reads the result from the server. */
function PhoneStep({ onDone }: { onDone: () => void }) {
  const {
    user, userId, phoneNumber, phoneNumberStatus, resolveVerifiedPhoneNumber, signOut,
    startPhoneVerification, confirmPhoneVerification, startPhoneReplacement, confirmPhoneReplacement,
    confirmPhoneTransfer, confirmPhoneLinkedDeletion,
  } = useAuth();
  const recovery = usePhoneRecoveryHandoff(user, signOut);
  const binding = useAccountPhoneBinding({
    active: true, ownerId: userId, firebaseUid: user?.uid, appPhone: phoneNumber, appStatus: phoneNumberStatus,
  });
  const replace = Boolean(binding.providerPhone);

  if (binding.status === "loading") return <p role="status">Checking phone number</p>;
  if (binding.status === "unavailable") {
    return (
      <>
        <p role="alert">Your phone number can’t be checked right now.</p>
        <Button className="mt-4 min-h-11 w-full" onClick={() => {
          void Promise.all([resolveVerifiedPhoneNumber(), binding.refreshProviderPhone()]).catch(() => undefined);
        }}>
          Try again
        </Button>
      </>
    );
  }
  return (
    <>
      <PhoneVerificationFlow
        {...recovery}
        ownerKey={userId ?? undefined}
        mode={replace ? "replace" : "link"}
        currentPhoneNumber={binding.linkedPhone}
        startVerification={(phone, options) =>
          (replace ? startPhoneReplacement : startPhoneVerification)(phone, { ...options, transport: "sms" })}
        confirmVerification={replace ? confirmPhoneReplacement : confirmPhoneVerification}
        confirmTransfer={confirmPhoneTransfer}
        confirmLinkedDeletion={confirmPhoneLinkedDeletion}
        confirmLabel="Save phone number"
        onCompleted={async (verified) => {
          await AccountIdentityService.syncCurrentUser(verified ?? user);
          onDone();
        }}
      />
      <div id="recaptcha-container" className="min-h-0" />
    </>
  );
}

function DocumentsStep({ requestId, onDone }: { requestId: string; onDone: () => void }) {
  const { user } = useAuth();
  const { isVaultUnlocked } = useVault();
  const [unlocking, setUnlocking] = useState(false);
  if (isVaultUnlocked) return <HostedDocumentPanel requestId={requestId} onChanged={onDone} />;
  return (
    <>
      <p>Unlock your vault here too. Its key never leaves this browser.</p>
      <Button className="mt-4 min-h-11 w-full" onClick={() => setUnlocking(true)}>Unlock vault</Button>
      {user ? (
        <VaultUnlockDialog
          user={user}
          open={unlocking}
          onOpenChange={setUnlocking}
          onSuccess={() => setUnlocking(false)}
          title="Unlock your vault"
          description="One needs it to encrypt the copies in this browser."
        />
      ) : null}
    </>
  );
}

function DesktopContinueContent() {
  useSessionChromeSuppression(true);
  const searchParams = useSearchParams();
  const { user, userId, loading, signOut } = useAuth();
  const hydrating = useSessionHydration();
  const request = readDesktopTaskRequest(searchParams);
  const account = request?.account;
  const [checked, setChecked] = useState<{ account: string; userId: string; same: boolean } | null>(null);
  useEffect(() => {
    if (!account || !userId) return;
    let current = true;
    void isDesktopAccount(account, userId)
      .catch(() => false)
      .then((same) => { if (current) setChecked({ account, userId, same }); });
    return () => { current = false; };
  }, [account, userId]);

  if (!request) {
    return (
      <DesktopPageFrame title="Link not valid">
        <p className="mt-2 text-sm text-muted-foreground">Start again from the One desktop app.</p>
      </DesktopPageFrame>
    );
  }
  const signInHref = `${ROUTES.LOGIN}?redirect=${encodeURIComponent(
    `${DESKTOP_CONTINUE_PATH}?${searchParams}`,
  )}`;
  if (loading || hydrating) return <DesktopPageFrame title="Checking sign-in" />;
  if (!user) {
    return (
      <DesktopPageFrame title="Sign in to continue">
        <p className="mt-2 text-sm text-muted-foreground">Use the same account as in the One desktop app.</p>
        <Button asChild className="mt-6 min-h-11 w-full">
          <Link href={signInHref}>Sign in to One</Link>
        </Button>
      </DesktopPageFrame>
    );
  }
  // An answer about an earlier account or link doesn't count.
  if (!userId || checked?.userId !== userId || checked.account !== account)
    return <DesktopPageFrame title="Checking sign-in" />;
  if (!checked.same) {
    return (
      <DesktopPageFrame title="This is a different account">
        <p className="mt-2 text-sm text-muted-foreground">
          This browser and the One desktop app are signed in to different accounts. Use the app’s account here.
        </p>
        <Button className="mt-6 min-h-11 w-full" onClick={() => void signOut({ redirectTo: signInHref })}>
          Use another account
        </Button>
      </DesktopPageFrame>
    );
  }

  const goBack = () => assignWindowLocation(desktopCallbackUrl(request, "done"));
  return (
    <DesktopPageFrame title={request.task === "phone" ? "Verify your phone number" : "Prepare your documents"}>
      <p className="mt-2 text-sm text-muted-foreground">
        Continue only if you just started this from the app on this computer.
      </p>
      <div className="mt-6 text-left text-sm">
        {request.task === "phone"
          ? <PhoneStep onDone={goBack} />
          : <DocumentsStep requestId={request.requestId} onDone={goBack} />}
      </div>
      <Button variant="ghost" className="mt-4 min-h-11 w-full" onClick={goBack}>
        Back to the One app
      </Button>
    </DesktopPageFrame>
  );
}

export default function DesktopContinuePage() {
  return (
    <Suspense fallback={<DesktopPageFrame title="Checking sign-in" />}>
      <DesktopContinueContent />
    </Suspense>
  );
}
