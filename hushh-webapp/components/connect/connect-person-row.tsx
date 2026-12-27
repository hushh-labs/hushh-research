"use client";

import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import type { ComponentProps, ReactNode } from "react";

import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { ConnectionStatusBadge } from "@/components/connections/connection-status-badges";
import { TooltipProvider } from "@/components/ui/tooltip";
import { connectPersonName, type ConnectPersonIdentity } from "@/lib/connections/person-label";
import type { DirectoryPerson, MutualConnectionMetadata } from "@/lib/services/connections-service";
import { cn } from "@/lib/utils";

/**
 * One compact person row for Connect's lists, in Feed's ordinary-row anatomy
 * (`components/feed/feed-row.tsx`): a 30px avatar well, the name with one
 * secondary line beneath it, and the actions in a column on the right.
 *
 * Presentation only. Typography comes from the page's `data-profile-type-scale`
 * scope through the same `data-slot` hooks the shared rows use, so this file
 * carries no font values.
 *
 * The profile-opening control and the trailing actions are siblings, never
 * nested: a tap on an action cannot reach the control that opens the person.
 * Names and secondary text wrap, and the row grows with them.
 */
const PERSON_ROW_CLASSNAME =
  "relative isolate grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1 after:pointer-events-none after:absolute after:bottom-0 after:left-[38px] after:right-0 after:h-px after:bg-[color:var(--app-separator)] after:content-[''] last:after:hidden";
const PERSON_ROW_IDENTITY_CLASSNAME =
  "grid min-h-[52px] w-full min-w-0 grid-cols-[30px_minmax(0,1fr)] items-center gap-x-2 py-1.5 text-left";

/**
 * A ConnectPersonRow in waiting: the same row, avatar well, 36px avatar and
 * name-over-one-line column, so the people who arrive take its place in the
 * first settled frame without the list moving.
 */
export function ConnectPersonRowSkeleton() {
  return (
    <div data-connect-person-row-skeleton="" aria-hidden="true" className={PERSON_ROW_CLASSNAME}>
      <div data-slot="person-row-identity" className={PERSON_ROW_IDENTITY_CLASSNAME}>
        <span className="grid w-[30px] place-items-center self-center">
          <span className="size-9 rounded-full bg-[color:var(--app-secondary-fill)] motion-safe:animate-pulse max-[350px]:size-8" />
        </span>
        <span className="min-w-0 space-y-1.5">
          <span className="block h-3.5 w-2/5 rounded-full bg-[color:var(--app-secondary-fill)] motion-safe:animate-pulse" />
          <span className="block h-3 w-3/5 rounded-full bg-[color:var(--app-tertiary-fill)] motion-safe:animate-pulse" />
        </span>
      </div>
    </div>
  );
}

export function ConnectPersonRow({
  leading,
  leadingInteractive = false,
  title,
  description,
  supplement,
  trailing,
  onOpen,
  openLabel,
  voiceLabel,
  testId = "connect-person-row",
  className,
}: {
  /** The avatar, already sized to fit the 30px well. */
  leading: ReactNode;
  leadingInteractive?: boolean;
  title: ReactNode;
  /** Relationship context, such as a connected date. Omitted when empty. */
  description?: ReactNode;
  /** An optional control that belongs under the text column but cannot sit inside the open control. */
  supplement?: ReactNode;
  trailing?: ReactNode;
  onOpen?: () => void;
  /** Accessible name for the open control, e.g. "Open Avery's profile". */
  openLabel?: string;
  voiceLabel?: string;
  testId?: string;
  className?: string;
}) {
  const IdentityControl = leadingInteractive || supplement ? PersonSelectionSurface : "button";
  const secondaryText = description ? (
    <span data-slot="settings-row-description" className="block w-fit min-w-0 max-w-full whitespace-normal [overflow-wrap:anywhere]">
      {description}
    </span>
  ) : null;
  const identity = (
    <>
      {/* Centered on the text block, as in Feed's rows: pinned to the top it sat above
          a one-line name and half a line above a name with a second line. */}
      <span data-slot="settings-row-leading" className="grid w-[30px] place-items-center self-center">
        {leading}
      </span>
      <span data-slot="settings-row-identity" className="min-w-0">
        <span data-slot="settings-row-title" className="block w-fit min-w-0 max-w-full whitespace-normal [overflow-wrap:anywhere] group-hover/connect-person:text-[color:var(--app-accent)]">
          {title}
        </span>
        {supplement ? (
          <span className="mt-0.5 flex min-w-0 flex-col items-start gap-y-0.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-1.5">
            {secondaryText}
            {secondaryText ? (
              <span aria-hidden="true" className="hidden text-[color:var(--app-secondary-label)] sm:inline">
                ·
              </span>
            ) : null}
            {supplement}
          </span>
        ) : secondaryText}
      </span>
    </>
  );

  return (
    <div
      data-testid={testId}
      data-row-layout="person-compact"
      data-voice-label={voiceLabel}
      className={cn(PERSON_ROW_CLASSNAME, className)}
    >
      {onOpen ? (
        <IdentityControl
          data-slot="person-row-identity"
          type="button"
          onClick={onOpen}
          aria-label={openLabel}
          className={cn(
            PERSON_ROW_IDENTITY_CLASSNAME,
            "group/connect-person rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)] active:opacity-80",
          )}
        >
          {identity}
        </IdentityControl>
      ) : (
        <div data-slot="person-row-identity" className={PERSON_ROW_IDENTITY_CLASSNAME}>{identity}</div>
      )}
      {trailing ? (
        <div
          data-slot="settings-row-trailing"
          className="flex shrink-0 items-center self-center"
        >
          {trailing}
        </div>
      ) : null}
    </div>
  );
}

/** Discovery shows a name, never contact identifiers or masked contact captions. */
export function ConnectDirectoryPersonRow({
  person,
  leading,
  supplement,
  ...props
}: Omit<ComponentProps<typeof ConnectPersonRow>, "title" | "description"> & {
  person: ConnectPersonIdentity & Partial<Pick<DirectoryPerson, "relationship" | "isRia" | "profileHint">>;
}) {
  const status = person.relationship === "pending_outgoing" ? "Request sent"
    : person.relationship === "pending_incoming" ? "Wants to connect" : undefined;
  const hint = person.profileHint;
  return (
    <ConnectPersonRow
      {...props}
      openLabel={hint ? `${props.openLabel ?? connectPersonName(person)}, ${hint}` : props.openLabel}
      leading={person.isRia === true ? (
        <span className="relative inline-flex shrink-0">
          {leading}
          <span className="pointer-events-none absolute -bottom-0.5 -right-0.5 flex size-3 items-center justify-center rounded-full bg-white">
            <TooltipProvider>
              <ConnectionStatusBadge
                verified
                interactive={false}
                className="size-3 rounded-none bg-transparent p-0"
                iconClassName="size-3"
              />
            </TooltipProvider>
          </span>
        </span>
      ) : leading}
      title={connectPersonName(person)}
      description={[status, hint].filter(Boolean).join(" · ")}
      supplement={supplement}
    />
  );
}

/**
 * Up to two overlapping portraits of the people two members have in common.
 * Decorative: the count beside it is the accessible name, so it is hidden from
 * assistive technology. Renders nothing when there is nobody to show.
 */
export function MutualAvatarStack({
  previews,
}: {
  previews: ReadonlyArray<ConnectPersonIdentity & { photoUrl?: string | null; publicPersonRef?: string | null }>;
}) {
  if (!previews.length) return null;
  return (
    <span className="isolate inline-flex shrink-0 items-center -space-x-1" data-testid="mutual-avatar-stack" aria-hidden="true">
      {previews.slice(0, 2).map((peer, index) => <ConnectionPersonAvatar
        key={peer.publicPersonRef ?? index}
        size="compact"
        className="!size-5 shrink-0 ring-1 ring-card"
        fallbackClassName="bg-foreground/10 text-[12px]"
        photoUrl={peer.photoUrl}
        label={connectPersonName(peer)}
      />)}
    </span>
  );
}

/**
 * The server-backed mutual-connection count under a directory row's text, with
 * the named preview only as an avatar and an accessible name. Renders nothing
 * when there are no mutual connections. The profile-opening control is a
 * button when the caller can open the list or the single mutual profile.
 */
export function DirectoryMutualLine({
  person,
  onOpenMutual,
  networkPersonRef,
  className,
}: {
  person: ConnectPersonIdentity & MutualConnectionMetadata;
  onOpenMutual?: (element: HTMLButtonElement) => void;
  networkPersonRef?: string;
  className?: string;
}) {
  const count = person.mutualConnectionCount ?? 0;
  if (count <= 0) return null;
  const previews = (person.mutualConnectionPreviews ?? (person.mutualConnectionPreview ? [person.mutualConnectionPreview] : [])).slice(0, Math.min(2, count));
  const preview = previews[0];
  const previewName = preview ? connectPersonName(preview) : "Hussh member";
  const label = count === 1 ? "Mutual connection" : `${count} mutual connections`;
  const content = (
    <>
      <MutualAvatarStack previews={previews} />
      <span data-slot="settings-row-description" className="min-w-0 [overflow-wrap:anywhere]">
        {label}
      </span>
    </>
  );
  const lineClassName = "flex min-w-0 items-center gap-1.5 text-left";
  return onOpenMutual ? (
    <button
      type="button"
      onClick={event => onOpenMutual(event.currentTarget)}
      aria-label={count > 1 ? `View all ${count} mutual connections with ${connectPersonName(person)}` : `Open mutual connection ${previewName}'s profile`}
      data-testid="mutual-connection"
      data-network-person={networkPersonRef}
      data-network-focus="mutual"
      className={cn(
        lineClassName,
        !networkPersonRef && "-my-2.5",
        "min-h-11 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]",
        className,
      )}
    >
      {content}
    </button>
  ) : (
    <div data-testid="mutual-connection" className={cn(lineClassName, className)}>
      {content}
    </div>
  );
}
