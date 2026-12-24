"use client";

import { useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { browserSignInLinks, type InAppBrowser } from "@/lib/auth/in-app-browser";
import { readPendingAttribution } from "@/lib/referral/pending-attribution";

export function InAppBrowserSignIn({
  platform,
  redirectPath,
}: {
  platform: InAppBrowser;
  redirectPath: string;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "manual">("idle");
  const browser = platform === "ios" ? "Safari" : "Chrome";
  const { url, external } = browserSignInLinks(
    platform, window.location.origin, redirectPath, readPendingAttribution(),
  );

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url);
      setCopyState("copied");
    } catch {
      setCopyState("manual");
    }
  }

  return (
    <div className="space-y-2 text-center text-sm">
      <p>To sign in with Google, Apple or Microsoft, open this page in {browser}.</p>
      <Button asChild fullWidth size="lg" className="min-h-[53px] rounded-[var(--auth-control-radius)] text-base font-semibold">
        <a href={external}>Open in {browser}</a>
      </Button>
      <p className="opacity-80">Or copy the link and paste it in {browser}.</p>
      <Button type="button" variant="none" effect="fade" className="min-h-11 font-semibold text-inherit!" onClick={copyLink}>
        <span aria-live="polite">{copyState === "copied" ? "Link copied" : "Copy link"}</span>
      </Button>
      {copyState === "manual" && (
        <label className="block">
          Press and hold to copy the link.
          <input
            readOnly
            value={url}
            onFocus={(event) => event.currentTarget.select()}
            className="mt-2 min-h-11 w-full rounded-[var(--app-input-radius)] border px-3 text-base"
          />
        </label>
      )}
    </div>
  );
}
