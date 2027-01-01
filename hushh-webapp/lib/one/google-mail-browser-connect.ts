"use client";

import {
  getGoogleIdentityServices,
  preloadGoogleIdentityServices,
} from "@/lib/contacts/google-contacts-token";

import { morphyToast } from "@hushh/morphy/ui/toast-utils";
import { desktopAccount } from "@/lib/desktop/account";
import { isHostedWebOAuthOrigin } from "./hosted-web-oauth-origins";

export { HOSTED_WEB_OAUTH_ORIGINS, isHostedWebOAuthOrigin, UAT_MAIL_ORIGIN } from "./hosted-web-oauth-origins";

const CONNECTOR_DIALOG_HEADINGS: Record<string, string> = {
  gmail: "Connect Gmail",
  drive: "Connect Google Drive",
};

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
 * no confirmation first. Mail and Calendar return a blocked popup to their own
 * connect action, where a fresh tap can resume the prepared sign-in.
 */
export const HOSTED_BROWSER_OAUTH_TIMEOUT_MS = 90_000;
export const HOSTED_BROWSER_OAUTH_RETURN_GRACE_MS = 5_000;
let latestAttempt = 0;

export async function requestHostedBrowserGoogleCode(
  clientId: string,
  scopes: string[],
  current: () => boolean,
  connector = "gmail",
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
  const retryFromConnect = connector === "gmail" || connector === "calendar";
  const titleText = CONNECTOR_DIALOG_HEADINGS[connector] ?? "Connect Google";
  const attempt = ++latestAttempt;
  return new Promise((resolve, reject) => {
    let dialog: HTMLDialogElement | undefined;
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
      if (settled || dialog?.open) return;
      sawPopupAway = true;
      clearReturnGrace();
    }

    function onWindowReturn() {
      if (settled || dialog?.open || !sawPopupAway) return;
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
      dialog?.remove();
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
    function open(offerRetry: boolean) {
      // A blocked attempt must never settle a later consent window.
      let retired = false;
      try {
        init({
          client_id: clientId,
          scope: scopes.join(" "),
          ux_mode: "popup",
          select_account: true,
          // Keep existing permissions. The Pod verifies and stores only this
          // connector's approved capabilities from Google's combined response.
          include_granted_scopes: true,
          callback: (result) => {
            if (!retired && assumedClosed && result.error !== "access_denied" && attempt === latestAttempt && current()) {
              // The window was still open after all, and its answer came too late to use.
              morphyToast.error("Google did not finish signing you in. Try again.");
            }
            if (retired || settled) return;
            if (result.error === "access_denied") return finish();
            finish(result.error ? undefined : result.code, "SIGN_IN_INCOMPLETE");
          },
          error_callback: (error) => {
            if (retired || settled) return;
            if (error?.type === "popup_closed") return finish();
            if (error?.type !== "popup_failed_to_open") return finish(undefined, "SIGN_IN_INCOMPLETE");
            retired = true;
            if (offerRetry && current()) askToContinue();
            else finish(undefined, "GOOGLE_POPUP_BLOCKED");
          },
        }).requestCode();
      } catch {
        if (!retired) finish(undefined, "SIGN_IN_INCOMPLETE");
      }
    }
    function askToContinue() {
      if (settled) return;
      const box = document.createElement("dialog");
      dialog = box;
      const heading = document.createElement("h2");
      heading.textContent = titleText;
      box.setAttribute("aria-label", titleText);
      box.className = "m-auto rounded-2xl bg-background p-6 text-foreground shadow-xl backdrop:bg-black/40";
      const allow = document.createElement("button");
      allow.textContent = "Continue with Google";
      allow.className = "mt-4 rounded-full bg-primary px-4 py-2 text-primary-foreground";
      const cancel = document.createElement("button");
      cancel.textContent = "Cancel";
      cancel.className = "ml-3 px-3 py-2";
      cancel.onclick = () => finish();
      box.oncancel = () => finish();
      allow.onclick = () => {
        if (settled || allow.disabled) return;
        if (!current()) return finish();
        allow.disabled = true;
        open(false);
      };
      box.append(heading, allow, cancel);
      document.body.append(box);
      try {
        box.showModal();
      } catch {
        finish(undefined, "SIGN_IN_INCOMPLETE");
      }
    }
    open(!retryFromConnect);
  });
}

export const requestMailBrowserCode = requestHostedBrowserGoogleCode;
