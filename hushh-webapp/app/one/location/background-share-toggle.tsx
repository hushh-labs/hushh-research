"use client";

import { useState } from "react";

import { BackgroundLocationDisclosureDialog } from "@/components/one-location/background-location-disclosure-dialog";

export interface BackgroundShareToggleProps {
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  requestAlwaysAuthorization: () => Promise<{ background: string }>;
}

/**
 * Opt-in switch for background location sharing. Turning it ON first presents
 * the prominent in-app background location disclosure before requesting system
 * authorization; we only flip enabled when background authorization is granted.
 * Turning it OFF is immediate.
 */
export function BackgroundShareToggle({
  enabled,
  onEnabledChange,
  requestAlwaysAuthorization,
}: BackgroundShareToggleProps) {
  const [disclosureOpen, setDisclosureOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [needsAlways, setNeedsAlways] = useState(false);

  const handleToggle = () => {
    if (enabled) {
      setNeedsAlways(false);
      onEnabledChange(false);
      return;
    }
    setDisclosureOpen(true);
  };

  const handleContinueDisclosure = async () => {
    setPending(true);
    try {
      const state = await requestAlwaysAuthorization();
      setDisclosureOpen(false);
      if (state.background === "available") {
        setNeedsAlways(false);
        onEnabledChange(true);
      } else {
        setNeedsAlways(true);
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        disabled={pending}
        onClick={handleToggle}
        className="inline-flex items-center gap-2 text-sm font-medium"
      >
        <span
          className={
            enabled
              ? "h-5 w-9 rounded-full bg-emerald-500"
              : "h-5 w-9 rounded-full bg-muted"
          }
        />
        Keep sharing in the background
      </button>
      {needsAlways ? (
        <p className="text-xs text-amber-600">
          Set location access to “Allow all the time” (Always) in Settings to
          keep sharing when the app is closed.
        </p>
      ) : null}
      <BackgroundLocationDisclosureDialog
        open={disclosureOpen}
        pending={pending}
        onOpenChange={setDisclosureOpen}
        onContinue={handleContinueDisclosure}
      />
    </div>
  );
}
