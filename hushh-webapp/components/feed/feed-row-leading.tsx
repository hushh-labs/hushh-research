"use client";

import type { ComponentType, CSSProperties } from "react";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { FeedEntityIcon } from "./feed-entity-icon";

type Icon = ComponentType<{ className?: string; color?: string }>;

/** One quiet colour per source, so a row's kind is visible before it is read. */
const TONE: Record<string, string> = {
  location: "var(--agent-location-blue)",
  consent: "var(--app-success)",
  connections: "var(--app-people)",
  finance: "var(--app-accent)",
  advisor: "var(--app-accent)",
  wallet: "var(--app-accent)",
  calendar: "var(--app-warning)",
  email: "var(--app-warning)",
};

function toneStyle(scope: string | undefined): CSSProperties {
  return { "--feed-tone": (scope && TONE[scope]) || "var(--app-secondary-label)" } as CSSProperties;
}

/**
 * The 36px lead of every Feed row: the person when there is one, with a small
 * source badge on their photo, otherwise the source icon in a tinted well.
 */
export function FeedRowLeading({ person, icon: Icon, symbol, scope, testId }: {
  person?: { displayName: string; photoUrl: string | null; personRef?: string | null; userId?: string | null } | null;
  icon: Icon;
  symbol?: string;
  scope?: string;
  testId?: string;
}) {
  if (!person) {
    return (
      <span
        data-slot="feed-row-leading"
        style={toneStyle(scope)}
        className="grid size-9 shrink-0 place-items-center rounded-full bg-[color:color-mix(in_srgb,var(--feed-tone)_14%,transparent)]"
      >
        <FeedEntityIcon icon={Icon} symbol={symbol} tinted />
      </span>
    );
  }
  return (
    <span data-slot="feed-row-leading" style={toneStyle(scope)} className="relative grid size-9 shrink-0 place-items-center">
      <ConnectionPersonAvatar
        userId={person.userId ?? undefined}
        personRef={person.personRef}
        minimumHitArea
        label={person.displayName}
        photoUrl={person.photoUrl}
        size="comfortable"
        className="size-9"
        fallbackClassName="bg-[color:var(--app-neutral-fill-strong)] font-semibold text-[color:var(--app-label)]"
        testId={testId}
      />
      <span
        data-slot="feed-source-badge"
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-1 -right-1 z-10 grid size-[18px] place-items-center rounded-full bg-[color:var(--feed-tone)] text-white ring-2 ring-[color:var(--app-card-surface-default-solid)] [&_svg]:size-[11px]"
      >
        <Icon color="currentColor" className="size-[11px]" />
      </span>
    </span>
  );
}
