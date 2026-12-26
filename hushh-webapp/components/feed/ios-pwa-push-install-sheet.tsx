"use client";

import { useState } from "react";
import { Capacitor } from "@capacitor/core";
import { Bell, Share2, Plus, X } from "@/components/icons";
import { Button } from "@hushh/morphy/ui/button";
import { cn } from "@/lib/utils";

const IOS_PWA_DISMISS_PREFIX = "hushh:one-ios-pwa-push-dismissed:v1:";

export function isIosSafariNonStandalone(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (Capacitor.isNativePlatform()) return false;
  const ua = navigator.userAgent || "";
  const isIos =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isIos) return false;
  const isStandalone =
    window.matchMedia?.("(display-mode: standalone)")?.matches === true ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  if (isStandalone) return false;
  return !("Notification" in window);
}

function readDismissed(userId: string | null | undefined): boolean {
  if (typeof window === "undefined") return false;
  try {
    return (
      window.localStorage.getItem(`${IOS_PWA_DISMISS_PREFIX}${userId?.trim() || "signed-in"}`) ===
      "1"
    );
  } catch {
    return false;
  }
}

function persistDismissed(userId: string | null | undefined): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${IOS_PWA_DISMISS_PREFIX}${userId?.trim() || "signed-in"}`, "1");
  } catch {
    // Keep in-memory dismissal when storage is unavailable.
  }
}

export function IosPwaPushInstallSheet({
  userId,
  className,
}: {
  userId?: string | null;
  className?: string;
}) {
  const [dismissed, setDismissed] = useState(() => readDismissed(userId));
  const [expanded, setExpanded] = useState(false);

  if (dismissed || !isIosSafariNonStandalone()) {
    return null;
  }

  const handleDismiss = () => {
    persistDismissed(userId);
    setDismissed(true);
  };

  return (
    <div
      role="region"
      aria-label="Enable notifications on iPhone or iPad"
      data-testid="ios-pwa-push-install-sheet"
      className={cn(
        "rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-3.5 shadow-[0_1px_2px_rgba(0,0,0,0.04)]",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)]"
          >
            <Bell className="size-4" />
          </span>
          <div className="min-w-0">
            <p className="text-[13px] font-semibold leading-[18px] text-[color:var(--app-primary-label)]">
              Get One alerts on your iPhone
            </p>
            <p className="mt-0.5 text-[12px] leading-[17px] text-[color:var(--app-secondary-label)]">
              Safari requires adding hussh One to your Home Screen before alerts can arrive.
            </p>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss Home Screen notification guide"
          onClick={handleDismiss}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors hover:bg-muted/70 hover:text-[color:var(--app-primary-label)]"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      {expanded ? (
        <ol className="mt-3 space-y-2 border-t border-[color:var(--app-separator)] pt-3 text-[12px] leading-[17px] text-[color:var(--app-primary-label)]">
          <li className="flex items-center gap-2">
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold">
              1
            </span>
            <Share2 className="size-3.5 shrink-0 text-[color:var(--app-accent)]" aria-hidden="true" />
            <span>Tap the Share button at the bottom of Safari.</span>
          </li>
          <li className="flex items-center gap-2">
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold">
              2
            </span>
            <Plus
              className="size-3.5 shrink-0 text-[color:var(--app-accent)]"
              aria-hidden="true"
            />
            <span>Scroll down and tap &ldquo;Add to Home Screen&rdquo;, then open One from there.</span>
          </li>
        </ol>
      ) : (
        <div className="mt-2.5 flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="none"
            effect="fade"
            size="sm"
            className="h-9 rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3.5 text-[12px] font-semibold text-[color:var(--app-accent)]"
            onClick={() => setExpanded(true)}
          >
            Show 2-step guide
          </Button>
        </div>
      )}
    </div>
  );
}
