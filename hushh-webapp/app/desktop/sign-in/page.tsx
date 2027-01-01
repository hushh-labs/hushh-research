"use client";

import Link from "next/link";
import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import {
  desktopCallbackUrl,
  readDesktopGoogleRequest,
  readDesktopSignInRequest,
  type DesktopSignInRequest,
} from "@/lib/auth/desktop-sign-in";
import { useSessionChromeSuppression } from "@/lib/auth/use-session-chrome-suppression";
import { useSessionHydration } from "@/lib/auth/use-session-hydration";
import { requestHostedBrowserGoogleCode } from "@/lib/one/google-mail-browser-connect";
import { DESKTOP_SIGN_IN_PATH, ROUTES } from "@/lib/navigation/routes";
import { desktopPlatformLabel, isDesktopDevicePlatform } from "@/lib/trusted-device/desktop-platform";
import { ApiService } from "@/lib/services/api-service";
import { assignWindowLocation } from "@/lib/utils/browser-navigation";

function Frame({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-sm px-6 pb-12 pt-[18vh] text-center">
      <h1 className="text-2xl font-semibold">{title}</h1>
      {children}
    </main>
  );
}

/** Google answers only One's website, so the app's request for Mail, Calendar or Drive runs here. */
function GoogleAccess({ request, google }: {
  request: DesktopSignInRequest;
  google: { clientId: string; scopes: string[] };
}) {
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const ask = async () => {
    setAsking(true);
    setError("");
    try {
      const code = await requestHostedBrowserGoogleCode(google.clientId, google.scopes, () => true);
      assignWindowLocation(desktopCallbackUrl(request, code));
    } catch {
      setError("Google did not finish. Try again.");
      setAsking(false);
    }
  };
  return (
    <Frame title="Connect Google to the One desktop app?">
      <p className="mt-4 text-sm text-muted-foreground">
        Continue only if you just started this from the app on this computer.
      </p>
      {error ? <p role="alert" className="mt-4 text-sm text-destructive">{error}</p> : null}
      <Button className="mt-6 min-h-11 w-full" disabled={asking} onClick={() => void ask()}>
        Continue with Google
      </Button>
    </Frame>
  );
}

function DesktopSignInContent() {
  useSessionChromeSuppression(true);
  const searchParams = useSearchParams();
  const { user, loading, signOut } = useAuth();
  const hydrating = useSessionHydration();
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState("");
  const request = readDesktopSignInRequest(searchParams);
  const googleRequest = readDesktopGoogleRequest(searchParams);
  const signInHref = `${ROUTES.LOGIN}?redirect=${encodeURIComponent(
    `${DESKTOP_SIGN_IN_PATH}?${searchParams}`,
  )}`;

  const pair = searchParams.get("pair");
  const platform = searchParams.get("platform");
  if (!request || (pair !== null && (!isDesktopDevicePlatform(platform) ||
      !/^[A-Za-z0-9+/]{122}==$/.test(pair) || googleRequest))) {
    return (
      <Frame title="Link not valid">
        <p className="mt-2 text-sm text-muted-foreground">
          Start sign-in again from the One desktop app.
        </p>
      </Frame>
    );
  }
  if (googleRequest) return <GoogleAccess request={request} google={googleRequest} />;
  if (loading || hydrating) return <Frame title="Checking sign-in" />;
  if (!user) {
    return (
      <Frame title="Sign in to continue">
        <p className="mt-2 text-sm text-muted-foreground">
          Then come back here to open the One desktop app.
        </p>
        <Button asChild className="mt-6 min-h-11 w-full">
          <Link href={signInHref}>Sign in to One</Link>
        </Button>
      </Frame>
    );
  }

  const approve = async () => {
    setApproving(true);
    setError("");
    try {
      if (pair) {
        const response = await ApiService.authorizeTrustedDevice({
          redirect_uri: `http://127.0.0.1:${request.port}/done`,
          code_challenge: request.challenge,
          code_challenge_method: "S256",
          device_public_key: pair,
          device_name: `One on ${desktopPlatformLabel(platform)}`,
          platform: platform!,
          state: request.state,
        });
        const payload = await response.json();
        if (!response.ok || typeof payload.redirect_url !== "string")
          throw new Error("Couldn’t pair this computer. Check your private agent and try again.");
        const callback = new URL(payload.redirect_url);
        const code = callback.searchParams.get("code");
        if (!code?.startsWith("tdc_") || callback.searchParams.get("state") !== request.state)
          throw new Error("This pairing request has expired.");
        assignWindowLocation(desktopCallbackUrl(request, code));
        return;
      }
      const code = await ApiService.approveDesktopSignIn(request.challenge);
      assignWindowLocation(desktopCallbackUrl(request, code));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t authorize this computer. Try again.");
      setApproving(false);
    }
  };

  return (
    <Frame title={pair ? `Pair One on ${desktopPlatformLabel(platform)}?` : "Authorize the One desktop app?"}>
      <p className="mt-4 text-sm text-muted-foreground">{pair ? "This computer will link to" : "One on this computer will be signed in as"}</p>
      <p className="mt-1 font-medium break-words">{user.email || user.displayName || "Your One account"}</p>
      <p className="mt-4 text-sm text-muted-foreground">
        Continue only if you just started this from the app on this computer.
      </p>
      {pair ? <p className="mt-4 text-sm text-muted-foreground">
        Then open Trusted devices on your phone and choose Enable Puppy for this computer.
      </p> : null}
      {error ? (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Button className="mt-6 min-h-11 w-full" disabled={approving} onClick={() => void approve()}>
        {pair ? "Pair computer" : "Authorize"}
      </Button>
      <Button
        variant="ghost"
        className="mt-2 min-h-11 w-full"
        disabled={approving}
        onClick={() => void signOut({ redirectTo: signInHref })}
      >
        Use another account
      </Button>
    </Frame>
  );
}

export default function DesktopSignInPage() {
  return (
    <Suspense fallback={<Frame title="Checking sign-in" />}>
      <DesktopSignInContent />
    </Suspense>
  );
}
