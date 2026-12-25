"use client";

import { useState } from "react";
import { ArrowRight, Loader2 } from "@/components/icons";
import { ConnectorBrandTile } from "@/components/agent/connector-brand-mark";
import { cn } from "@/lib/utils";

const MUSE_BUBBLE_SURFACE_CLASSNAME =
  "rounded-[6px_18px_18px_18px] bg-[color:color-mix(in_oklab,var(--foreground)_6%,var(--background))] px-[clamp(0.875rem,2.2vw,1rem)] py-[clamp(0.7rem,2vw,0.8rem)] text-one-body leading-[1.5] text-foreground [overflow-wrap:anywhere]";

export type MuseConnectorAppRow = {
  id: string;
  provider: string;
  title: string;
  detail: string;
  connected?: boolean;
  onActivate: (trigger: HTMLButtonElement) => Promise<void> | void;
};

const CONNECTOR_COPY: Record<string, { title: string; detail: string }> = {
  gmail: {
    title: "Gmail",
    detail: "Manage your inbox and draft replies",
  },
  calendar: {
    title: "Google Calendar",
    detail: "Add, update, and reschedule events",
  },
  drive: {
    title: "Google Drive",
    detail: "Find, read, and summarize your files",
  },
  contacts: {
    title: "Google Contacts",
    detail: "Look up contacts when drafting messages",
  },
  plaid: {
    title: "Bank & cards",
    detail: "View balances, cash flow, and holdings",
  },
  stripe: {
    title: "Stripe",
    detail: "Manage billing, subscriptions, and payouts",
  },
  location: {
    title: "Location",
    detail: "Share your live location with people you choose",
  },
  custom: {
    title: "Custom Connections",
    detail: "Connect external tools and services",
  },
};

export function museConnectorCopyFor(provider: string, fallbackTitle?: string): {
  title: string;
  detail: string;
} {
  const key = provider.trim().toLowerCase();
  const known = CONNECTOR_COPY[key];
  if (known) return known;
  return {
    title: fallbackTitle?.trim() || provider,
    detail: "Connect this service to use it with One",
  };
}

export function MuseConnectorAppsCard({
  items,
  disabled = false,
}: {
  items: readonly MuseConnectorAppRow[];
  disabled?: boolean;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);

  if (items.length === 0) return null;

  return (
    <section
      data-testid="muse-connector-apps-card"
      aria-label="Connect your apps"
      className={cn(
        MUSE_BUBBLE_SURFACE_CLASSNAME,
        "w-full max-w-[25rem]",
      )}
    >
      <strong className="mb-1.5 block text-sm font-semibold text-foreground">
        Connect your apps
      </strong>
      <div className="flex flex-col gap-0.5">
        {items.map((item) => {
          const isBusy = busyId === item.id;
          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled || Boolean(busyId)}
              onClick={async (event) => {
                const trigger = event.currentTarget;
                setBusyId(item.id);
                try {
                  await item.onActivate(trigger);
                } finally {
                  setBusyId((current) => (current === item.id ? null : current));
                }
              }}
              className="flex min-h-14 w-full items-center gap-3 rounded-[0.7rem] px-2 py-2 text-left transition-colors hover:bg-foreground/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] disabled:pointer-events-none disabled:opacity-60"
            >
              <ConnectorBrandTile
                provider={item.provider}
                hintText={item.title}
                className="size-9 shrink-0 rounded-[0.55rem] bg-background"
              />
              <span className="min-w-0 flex-1">
                <b className="block truncate text-sm font-semibold text-foreground">
                  {item.title}
                </b>
                <small className="block truncate text-xs text-muted-foreground">
                  {item.detail}
                </small>
              </span>
              {isBusy ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
              ) : item.connected ? (
                <span className="shrink-0 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                  Connected
                </span>
              ) : (
                <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}
