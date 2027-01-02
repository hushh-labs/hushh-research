"use client";

import {
  getGoogleIdentityServices,
  preloadGoogleIdentityServices,
} from "@/lib/contacts/google-contacts-token";

import { morphyToast } from "@hushh/morphy/ui/toast-utils";
import { desktopAccount } from "@/lib/desktop/account";
import { isHostedWebOAuthOrigin } from "./hosted-web-oauth-origins";

export { HOSTED_WEB_OAUTH_ORIGINS, isHostedWebOAuthOrigin, UAT_MAIL_ORIGIN } from "./hosted-web-oauth-origins";

type CodeClientOptions = {
  client_id: string;
  scope: string;
  ux_mode: "popup";
  select_account: boolean;
  include_granted_scopes: boolean;
  callback: (response: { code?: string; error?: string }) => void;
  error_callback: (error?: { type?: string }) => void;
};

/**
 * Open Google's sign-in straight from the click that started the connection, with
 * no confirmation first. All hosted connectors return a blocked popup to their own
 * connect action, where a fresh tap can resume the prepared sign-in.
 */
export const HOSTED_BROWSER_OAUTH_TIMEOUT_MS = 90_000;
export const HOSTED_BROWSER_OAUTH_RETURN_GRACE_MS = 5_000;
let latestAttempt = 0;

export async function requestHostedBrowserGoogleCode(
  clientId: string,
  scopes: string[],
  current: () => boolean,
  { includeGrantedScopes = true }: { includeGrantedScopes?: boolean } = {},
): Promise<string> {
  const desktop = desktopAccount();
  if (desktop) {
    const code = await desktop.googleCode(clientId, scopes.join(" ")).catch(() => {
      throw new Error("SIGN_IN_INCOMPLETE");
    });
    if (code && current()) return code;
    throw new Error("SIGN_IN_CANCELLED");
  }
  if (!getGoogleIdentityServices()?.accounts?.oauth2) await preloadGoogleIdentityServices();
  const oauth = getGoogleIdentityServices()?.accounts?.oauth2 as
    | { initCodeClient?: (options: CodeClientOptions) => { requestCode(): void } }
    | undefined;
  if (!isHostedWebOAuthOrigin(location.origin) || !oauth?.initCodeClient || !current()) {
    throw new Error("SIGN_IN_INCOMPLETE");
  }
  const init = oauth.initCodeClient.bind(oauth);
  const attempt = ++latestAttempt;
  return new Promise((resolve, reject) => {
    let settled = false;
    let assumedClosed = false;
    let sawPopupAway = false;
    let returnGraceTimer: ReturnType<typeof setTimeout> | undefined;

    function clearReturnGrace() {
      if (returnGraceTimer !== undefined) {
        clearTimeout(returnGraceTimer);
        returnGraceTimer = undefined;
      }
    }

    function onWindowAway() {
      if (settled) return;
      sawPopupAway = true;
      clearReturnGrace();
    }

    function onWindowReturn() {
      if (settled || !sawPopupAway) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      clearReturnGrace();
      // Coming back with no answer from Google almost always means the person closed its window, which it does
      // not always report. That is their choice, so it ends as one and the UI unlocks.
      returnGraceTimer = setTimeout(() => {
        assumedClosed = true;
        finish();
      }, HOSTED_BROWSER_OAUTH_RETURN_GRACE_MS);
    }

    function onVisibilityChange() {
      if (typeof document === "undefined") return;
      if (document.visibilityState === "hidden") onWindowAway();
      else onWindowReturn();
    }

    if (typeof window !== "undefined") {
      window.addEventListener("blur", onWindowAway);
      window.addEventListener("focus", onWindowReturn);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    function finish(code?: string, errorCode = "SIGN_IN_CANCELLED") {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearReturnGrace();
      clearInterval(sessionCheck);
      if (typeof window !== "undefined") {
        window.removeEventListener("blur", onWindowAway);
        window.removeEventListener("focus", onWindowReturn);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (code && current()) resolve(code);
      else reject(new Error(errorCode));
    }
    const timeout = setTimeout(
      () => finish(undefined, "SIGN_IN_INCOMPLETE"),
      HOSTED_BROWSER_OAUTH_TIMEOUT_MS,
    );
    const sessionCheck = setInterval(() => {
      if (!current()) finish();
    }, 500);
    try {
      init({
        client_id: clientId,
        scope: scopes.join(" "),
        ux_mode: "popup",
        select_account: true,
        include_granted_scopes: includeGrantedScopes,
        callback: (result) => {
          if (assumedClosed && result.error !== "access_denied" && attempt === latestAttempt && current()) {
            morphyToast.error("Google did not finish signing you in. Try again.");
          }
          if (settled) return;
          if (result.error === "access_denied") return finish();
          finish(result.error ? undefined : result.code, "SIGN_IN_INCOMPLETE");
        },
        error_callback: (error) => {
          if (settled) return;
          if (error?.type === "popup_closed") return finish();
          finish(undefined, error?.type === "popup_failed_to_open" ? "GOOGLE_POPUP_BLOCKED" : "SIGN_IN_INCOMPLETE");
        },
      }).requestCode();
    } catch {
      finish(undefined, "SIGN_IN_INCOMPLETE");
    }
  });
}

export const requestMailBrowserCode = requestHostedBrowserGoogleCode;
