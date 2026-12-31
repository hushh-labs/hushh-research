"use client";

/**
 * Route a Universal Link / App Link back into the running app.
 *
 * The OS half of this is a claim on both sides: `applinks:<domain>` in the iOS
 * entitlements plus a matching path in the served
 * `.well-known/apple-app-site-association`, and an `autoVerify` https intent
 * filter plus `.well-known/assetlinks.json` on Android. When those line up, the
 * system stops opening Safari or Chrome and hands the URL to the app instead.
 *
 * It hands it to the app as an event, not as navigation. Without this listener
 * the app would receive the OAuth return and simply sit on whatever screen it
 * was already showing, which reads to a person as "nothing happened" after they
 * finished connecting an account. This is the half that turns the handoff into
 * an arrival.
 *
 * Only same-origin paths are followed. An incoming URL is attacker-influenced
 * (anyone can send a link), so an origin that is not ours is ignored rather
 * than navigated to.
 */

import { useEffect } from "react";
import { useRouter } from "next/navigation";

import { announceCommerceReturn, commerceReturnAttempt } from "@/lib/services/scope-commerce-browser";
import { APP_FRONTEND_ORIGIN } from "@/lib/config";
import { isNativePlaidLinkOpen } from "@/lib/finance/brokerage/native-plaid-session";
import { desktopAccount } from "@/lib/desktop/account";
import { DESKTOP_RETURN_EVENT } from "@/lib/desktop/provider-return";
import { ROUTES } from "@/lib/navigation/routes";
import { markDriveChatRecoveryReturned } from "@/lib/agent/drive-oauth-chat-recovery";
import { buildOneInviteLandingPath } from "@/lib/one-location/circle-join-url";
import { IDENTITY_VERIFICATION_RETURN_EVENT } from "@/lib/services/identity-verification-service";

export const NATIVE_DEEP_LINK_NAVIGATION_EVENT = "hushh:native-deep-link-navigation";
export const NATIVE_CONNECTOR_RETURN_EVENT = "hushh:native-connector-return";
export const NATIVE_DRIVE_PICKER_RETURN_EVENT =
  "hushh:native-drive-picker-return";

export type NativeConnectorReturn = {
  attemptId: string;
  outcome: "ready" | "cancelled" | "failed";
};

/**
 * Keep file-selection handoffs distinct from connection handoffs. Both are
 * opaque browser arrivals, but a selected-file candidate must never be
 * mistaken for a completed credential connection (or vice versa).
 */
export type NativeDrivePickerReturn = NativeConnectorReturn;

function followDeepLink(path: string, router: { replace: (path: string) => void }): void {
  window.dispatchEvent(new Event(NATIVE_DEEP_LINK_NAVIGATION_EVENT));
  announceCommerceReturn(path);
  if (path === `${ROUTES.ONE_IDENTITY_VERIFICATION}?stripe_return=1`) {
    void import("@capacitor/browser").then(({ Browser }) => Browser.close()).catch(() => undefined);
    window.dispatchEvent(new Event(IDENTITY_VERIFICATION_RETURN_EVENT));
  }
  router.replace(path);
}

function knownOrigins(): string[] {
  const configured = String(APP_FRONTEND_ORIGIN || "")
    .trim()
    .replace(/\/+$/, "");
  const origins = [
    configured,
    "https://one.hussh.si",
    "https://stage.one.hussh.si",
    "https://uat.one.hussh.si",
    "https://dev.one.hussh.si",
    "https://one.hushh.si",
    "https://stage.one.hushh.si",
    "https://uat.one.hushh.si",
    "https://dev.one.hushh.si",
    "https://one.hushh.ai",
    "https://stage.one.hushh.ai",
    "https://uat.one.hushh.ai",
    "https://dev.one.hushh.ai",
    "https://one.hussh.ai",
    "https://stage.one.hussh.ai",
    "https://uat.one.hussh.ai",
    "https://dev.one.hussh.ai",
  ];
  return origins.filter(Boolean);
}

function isPlaidOAuthReturn(path: string): boolean {
  const pathname = path.split(/[?#]/)[0] ?? "";
  return (
    pathname === ROUTES.KAI_PLAID_OAUTH_RETURN ||
    pathname === ROUTES.LEGACY_ONE_KAI_PLAID_OAUTH_RETURN ||
    pathname === ROUTES.LEGACY_KAI_PLAID_OAUTH_RETURN
  );
}

/**
 * Whether to navigate to an incoming link's path. A Plaid return that lands
 * while the native SDK still has Link open belongs to that session, not to
 * the router (see native-plaid-session.ts).
 */
export function shouldFollowDeepLink(path: string): boolean {
  return !(isPlaidOAuthReturn(path) && isNativePlaidLinkOpen());
}

/** The in-app path to navigate to, or null when the URL is not ours to follow. */
export function resolveDeepLinkPath(rawUrl: string): string | null {
  const value = String(rawUrl || "").trim();
  if (!value) return null;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;

  const origin = `${parsed.protocol}//${parsed.host}`;
  if (!knownOrigins().includes(origin)) return null;
  if (parsed.pathname.startsWith("/email/unsubscribe")) return null;
  const fullPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (
    parsed.pathname === ROUTES.PROFILE_ACCOUNT &&
    parsed.hash === "#email-updates" &&
    !parsed.search
  ) {
    return fullPath;
  }
  if (
    [ROUTES.PROFILE_ACCOUNT, ROUTES.PROFILE_PAYOUTS].some(
      (route) => route === parsed.pathname,
    ) &&
    !commerceReturnAttempt(fullPath)
  ) {
    return null;
  }

  // Never route a real invite token to a dynamic page that the native static
  // export did not emit. This is only a transport alias, not an acceptance.
  if (parsed.pathname.startsWith("/one/location/invite/")) {
    const match = /^\/one\/location\/invite\/([A-Za-z0-9_-]+)\/?$/.exec(parsed.pathname);
    return match?.[1] ? buildOneInviteLandingPath(match[1]) : null;
  }

  // Preserve the query and hash: an OAuth return carries its state there, and
  // dropping it would strand the flow just as surely as opening a browser.
  return `${parsed.pathname}${parsed.search}${parsed.hash}` || "/";
}

/**
 * Native Drive OAuth returns are opaque handoffs, never routes. They must be
 * consumed before generic navigation so an external URL cannot replace the
 * mounted chat, composer, or draft while the owner finishes activation.
 */
export function resolveNativeConnectorReturn(
  rawUrl: string,
): NativeConnectorReturn | null {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "hushh:" ||
    parsed.hostname !== "connectors" ||
    parsed.pathname !== "/return" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.hash
  ) {
    return null;
  }
  const keys = [...parsed.searchParams.keys()];
  if (
    keys.length !== 2 ||
    !keys.includes("attemptId") ||
    !keys.includes("outcome")
  ) {
    return null;
  }
  const attemptIds = parsed.searchParams.getAll("attemptId");
  const outcomes = parsed.searchParams.getAll("outcome");
  const attemptId = attemptIds[0] || "";
  const outcome = outcomes[0];
  if (
    attemptIds.length !== 1 ||
    outcomes.length !== 1 ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(attemptId) ||
    (outcome !== "ready" && outcome !== "cancelled" && outcome !== "failed")
  ) {
    return null;
  }
  return { attemptId, outcome };
}

/**
 * Native Google Picker returns are opaque events, never app navigation. The
 * exact path is part of the protocol so a connection return cannot release a
 * staged selection, and no callback can inject a provider URL or file data
 * into the mounted chat.
 */
export function resolveNativeDrivePickerReturn(
  rawUrl: string,
): NativeDrivePickerReturn | null {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "hushh:" ||
    parsed.hostname !== "connectors" ||
    parsed.pathname !== "/picker-return" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.hash
  ) {
    return null;
  }
  const keys = [...parsed.searchParams.keys()];
  if (
    keys.length !== 2 ||
    !keys.includes("attemptId") ||
    !keys.includes("outcome")
  ) {
    return null;
  }
  const attemptIds = parsed.searchParams.getAll("attemptId");
  const outcomes = parsed.searchParams.getAll("outcome");
  const attemptId = attemptIds[0] || "";
  const outcome = outcomes[0];
  if (
    attemptIds.length !== 1 ||
    outcomes.length !== 1 ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(attemptId) ||
    (outcome !== "ready" && outcome !== "cancelled" && outcome !== "failed")
  ) {
    return null;
  }
  return { attemptId, outcome };
}

/** The desktop app hands over a provider return. One never left, so payout and
 * card setup refresh in place; the other returns open the page that reports them. */
export function followDesktopReturn(rawPath: string, router: { replace: (path: string) => void }): void {
  if (!rawPath.startsWith("/")) return;
  // Resolving, not joining, keeps "//host" from reading as a One path.
  const path = resolveDeepLinkPath(new URL(rawPath, "https://one.hussh.ai").href);
  if (!path) return;
  window.dispatchEvent(new CustomEvent<string>(DESKTOP_RETURN_EVENT, { detail: path }));
  if (commerceReturnAttempt(path)) announceCommerceReturn(path);
  else if (path.split(/[?#]/)[0] !== ROUTES.ONE_MARKETPLACE) followDeepLink(path, router);
}

export function useDeepLinkReturn(): void {
  const router = useRouter();

  useEffect(() => desktopAccount()?.onReturn((path) => followDesktopReturn(path, router)), [router]);

  useEffect(() => {
    let disposed = false;
    let remove: (() => void) | undefined;
    let latestConnectorReturn = "";
    let latestPickerReturn = "";
    let receivedLiveUrl = false;

    void (async () => {
      const { Capacitor } = await import("@capacitor/core");
      if (!Capacitor.isNativePlatform() || disposed) return;

      const { App } = await import("@capacitor/app");

      const consume = (rawUrl: string) => {
        const connectorReturn = resolveNativeConnectorReturn(rawUrl);
        if (connectorReturn) {
          const key = `${connectorReturn.attemptId}:${connectorReturn.outcome}`;
          if (latestConnectorReturn === key || disposed) return;
          latestConnectorReturn = key;
          markDriveChatRecoveryReturned({
            attemptId: connectorReturn.attemptId,
            reason: "native_oauth",
          });
          window.dispatchEvent(
            new CustomEvent<NativeConnectorReturn>(
              NATIVE_CONNECTOR_RETURN_EVENT,
              {
                detail: connectorReturn,
              },
            ),
          );
          return;
        }
        const pickerReturn = resolveNativeDrivePickerReturn(rawUrl);
        if (pickerReturn) {
          const key = `${pickerReturn.attemptId}:${pickerReturn.outcome}`;
          if (latestPickerReturn === key || disposed) return;
          latestPickerReturn = key;
          markDriveChatRecoveryReturned({
            attemptId: pickerReturn.attemptId,
            reason: "native_picker",
          });
          window.dispatchEvent(
            new CustomEvent<NativeDrivePickerReturn>(
              NATIVE_DRIVE_PICKER_RETURN_EVENT,
              {
                detail: pickerReturn,
              },
            ),
          );
          return;
        }
        const path = resolveDeepLinkPath(rawUrl);
        if (path && !disposed && shouldFollowDeepLink(path)) followDeepLink(path, router);
      };

      // Register the listener before reading the cold URL so an early OAuth
      // return cannot race generic navigation during app bootstrap.
      const handle = await App.addListener("appUrlOpen", (event) => {
        receivedLiveUrl = true;
        consume(event.url);
      });
      if (disposed) {
        void handle.remove();
        return;
      }
      remove = () => void handle.remove();

      // A cold start opens the app directly on the link, so the event may have
      // fired before the web runtime mounted. Ask for it after subscribing.
      try {
        const launch = await App.getLaunchUrl();
        // A delayed cold-start read must not overwrite a newer tap (or replay
        // the same arrival already delivered by appUrlOpen).
        if (launch?.url && !receivedLiveUrl) consume(launch.url);
      } catch {
        // A missing launch URL is the normal case, not a failure.
      }
    })();

    return () => {
      disposed = true;
      remove?.();
    };
  }, [router]);
}
