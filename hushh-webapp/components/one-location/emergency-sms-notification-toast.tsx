"use client";

import { ChevronRight, MapPin } from "@/components/icons";
import { SmsTextIcon } from "@/components/one-location/redesign/sms-text-icon";

import { Icon } from "@hushh/morphy/ui";

export function EmergencySmsNotificationToast({
  title,
  description,
  onOpen,
  onDismiss,
  address,
  addressLoading,
  coordinatesFallback,
}: {
  title: string;
  description: string;
  onOpen: () => void;
  onDismiss?: () => void;
  /** Reverse-geocoded last-known address of the sender, if resolved. */
  address?: string | null;
  /** True while the last-known address is being resolved. */
  addressLoading?: boolean;
  /** "lat, lng" shown when no street address is available. */
  coordinatesFallback?: string;
}) {
  const hasLocationLine = Boolean(address || addressLoading || coordinatesFallback);

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-one-location-emergency-sms-alert
      className="flex w-full flex-col gap-3 text-left text-white break-words"
    >
      <div className="flex items-start gap-3">
        <span className="relative mt-0.5 grid size-10 shrink-0 place-items-center rounded-full bg-[color:var(--app-destructive)] ring-2 ring-inset ring-white/80">
          <span className="absolute inset-0 animate-ping rounded-full bg-white/25 motion-reduce:animate-none" />
          <SmsTextIcon bare className="relative text-[11px] text-white" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-white">
            Emergency SMS
          </p>
          <p className="mt-0.5 text-[15px] font-bold leading-5 text-white">
            {title}
          </p>
          <p className="mt-1 text-[13px] leading-5 text-white">
            {description}
          </p>
        </div>
      </div>

      {hasLocationLine ? (
        <div className="flex items-start gap-1.5 text-white/90">
          <Icon
            icon={MapPin}
            size="sm"
            className="mt-0.5 shrink-0 text-white/90"
            aria-hidden="true"
          />
          <span className="sr-only">Last known location: </span>
          {addressLoading && !address ? (
            <span
              className="mt-0.5 h-3.5 w-40 max-w-full animate-pulse rounded bg-white/25 motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <p className="min-w-0 text-[13px] leading-5 text-white/90">
              {address ?? coordinatesFallback}
            </p>
          )}
        </div>
      ) : null}

      <button
        type="button"
        onClick={onOpen}
        className="press-scale flex min-h-11 w-full items-center justify-between rounded-[var(--app-radius-pill)] border border-white bg-white px-4 text-sm font-semibold text-red-700 shadow-sm transition-colors hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-red-600"
      >
        <span className="flex items-center gap-2">
          <Icon icon={MapPin} size="sm" aria-hidden="true" />
          View live location
        </span>
        <Icon icon={ChevronRight} size="sm" aria-hidden="true" />
      </button>
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          className="press-scale min-h-11 rounded-[var(--app-radius-pill)] border border-white/50 px-4 text-sm font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
        >
          Dismiss alarm
        </button>
      ) : null}
    </div>
  );
}
