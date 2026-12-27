"use client";

import { useEffect, useRef, useState } from "react";
import { snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { Check, Link2, MoreHorizontal, Plus, Share2 } from "@/components/icons";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  chosenDestination, copyWhenReady, isFreshOneUseLink, isOneUse, linkAddress, linkIsShareable, linkSummary, statusAccounts,
  type LinkFields,
} from "@/lib/calendar/calendar-booking-link-model";
import { CacheService } from "@/lib/services/cache-service";
import { ownerRequest, type Link, type Review, type Workspace } from "@/lib/services/calendar-booking-links";
import type { GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { BookingLinkDialog } from "./booking-link-dialog";

const BOOKING_WORKSPACE_CACHE_PREFIX = "calendar_booking_workspace_";
const BOOKING_WORKSPACE_TTL_MS = 60_000;
const bookingWorkspaceInFlight = new Map<string, Promise<Workspace>>();
let bookingCacheSubscribed = false;

function ensureBookingCacheSubscribed(): void {
  if (bookingCacheSubscribed || typeof window === "undefined") return;
  bookingCacheSubscribed = true;
  const drop = () => {
    bookingWorkspaceInFlight.clear();
    CacheService.getInstance().invalidatePattern(BOOKING_WORKSPACE_CACHE_PREFIX);
  };
  subscribeAuthSessionGeneration(drop);
  subscribeVaultSessionEpoch(drop);
}

export function invalidateBookingWorkspaceCache(): void {
  bookingWorkspaceInFlight.clear();
  CacheService.getInstance().invalidatePattern(BOOKING_WORKSPACE_CACHE_PREFIX);
}

function bookingWorkspaceCacheKey(selectedEmail: string | null | undefined): string | null {
  ensureBookingCacheSubscribed();
  const owner = snapshotValidatedAuthSessionOwner();
  if (!owner?.userId) return null;
  return `${BOOKING_WORKSPACE_CACHE_PREFIX}${owner.userId}:${owner.generation}:${snapshotVaultSessionEpoch()}:${(selectedEmail ?? "").toLowerCase()}`;
}

/** Same centered column as the three Calendar tabs. */
export const BOOKING_CARD_CLASS = "mx-auto my-3 w-full min-w-0 max-w-[calc(var(--app-shell-agent)-2*var(--page-inline-gutter-standard))] rounded-2xl p-0 text-sm [overflow-wrap:anywhere]";
const secondary = "text-[color:var(--app-secondary-label)]";
const message = (failure: unknown) => (failure instanceof Error && failure.message ? failure.message : "Try again.");
/** A single-use link may already exist, so retrying could make a second one. */
class UncertainSave extends Error {
  constructor() { super("We could not confirm this link allows one use. Check Booking Links before trying again."); }
}

/** Booking links for the Invitations tab: one quiet row to make a link, then the links people can use. */
/** The Booking control inside the hero banner: a plain 14px semibold blue link, no fill and no border, 44px tall to touch. */
const BOOKING_BANNER_CLASS = "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-[9px] px-1 text-[14px] font-semibold leading-[1.4] text-[#0a58ca] hover:text-[#0044a8] active:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0a58ca] disabled:opacity-60 dark:text-[#8ec5ff] dark:hover:text-[#b4d6ff]";

export function BookingLinksCard({ getIdToken, status, preferredAccountId, close, variant = "card" }: {
  getIdToken: () => Promise<string>;
  /** `pill` is the compact Booking control that sits beside the Invitations heading and opens everything in one dialog. `banner` is the same control drawn as the plain blue link in the Invitations hero banner. */
  variant?: "card" | "pill" | "banner";
  status?: GoogleCalendarStatus;
  /** The account chosen in Calendar. A link books into it when it can be written to. */
  preferredAccountId?: string;
  close?: () => void;
}) {
  const getToken = useRef(getIdToken);
  useEffect(() => { getToken.current = getIdToken; });
  const [workspace, setWorkspace] = useState<Workspace>();
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const [creating, setCreating] = useState(false);
  const [readyLink, setReadyLink] = useState<Link>();
  const [sharingExisting, setSharingExisting] = useState(false);
  const [revoking, setRevoking] = useState<Link>();
  const trigger = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [rowError, setRowError] = useState("");
  const [copied, setCopied] = useState("");
  const [notice, setNotice] = useState("");
  const calendarAccounts = statusAccounts(status);
  const preference = preferredAccountId ?? (status?.private_agent_required ? "default" : undefined);
  const selected = calendarAccounts.find(account => account.id === preference);
  const selectedEmail = selected?.email;
  const workspaceKey = bookingWorkspaceCacheKey(selectedEmail);
  const lastRevisionRef = useRef(revision);

  useEffect(() => {
    let active = true;
    const force = revision !== lastRevisionRef.current;
    lastRevisionRef.current = revision;
    if (!force && workspaceKey) {
      const cached = CacheService.getInstance().peek<Workspace>(workspaceKey);
      if (cached?.isFresh) {
        setWorkspace(cached.data);
        setLoadError("");
        return () => { active = false; };
      }
    }
    const flightKey = workspaceKey ?? `anon:${(selectedEmail ?? "").toLowerCase()}`;
    let inflight = !force ? bookingWorkspaceInFlight.get(flightKey) : undefined;
    if (!inflight) {
      const promise = getToken.current()
        .then(token => ownerRequest<Workspace>(token, {
          action: "workspace",
          ...(selectedEmail ? { expected_destination_email: selectedEmail } : {}),
        }))
        .then(data => {
          if (workspaceKey) {
            CacheService.getInstance().set(workspaceKey, data, BOOKING_WORKSPACE_TTL_MS);
          }
          return data;
        })
        .finally(() => {
          if (bookingWorkspaceInFlight.get(flightKey) === promise) {
            bookingWorkspaceInFlight.delete(flightKey);
          }
        });
      bookingWorkspaceInFlight.set(flightKey, promise);
      inflight = promise;
    }
    void inflight
      .then(data => { if (active) { setWorkspace(data); setLoadError(""); } })
      .catch(failure => { if (active) setLoadError(message(failure)); });
    return () => { active = false; };
  }, [revision, selectedEmail, workspaceKey]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const accounts = workspace?.accounts ?? [];
  const destination = selected?.writable === false ? undefined : chosenDestination(accounts, preference, selected?.email);
  const selectionUnavailable = Boolean(selected?.writable && selected.email && !destination);
  const canCreate = !loadError && !selectionUnavailable && accounts.some(account => account.writable);
  let unavailableMessage = loadError || "Checking Calendar accounts…";
  if (workspace && !loadError) {
    unavailableMessage = selectionUnavailable
      ? "The selected Calendar account is connected but unavailable for public booking links."
      : calendarAccounts.some(account => account.writable)
        ? "Your Calendar is connected. The booking service needs an account it can use for scheduling."
        : "Booking links need a writable Google Calendar account.";
  }
  const links = workspace?.links ?? [];
  const pending = workspace?.bookings.filter(booking => booking.status === "pending" || booking.status === "creating") ?? [];

  /**
   * Reviews, then confirms. A single-use request is checked twice: the review must carry exactly one
   * use before anything is confirmed, and the saved link must be one active, unused use before its
   * address can be copied.
   */
  async function saveLink(body: { id?: string; event: Record<string, unknown>; expected_destination_email?: string }): Promise<Link> {
    const token = await getToken.current();
    const single = isOneUse(body.event);
    const draft = await ownerRequest<Review>(token, { action: "review", ...body });
    if (single && !isOneUse(draft.event)) throw new Error("One use was not set, so no link was made. Try again.");
    let saved: Link;
    try { saved = await ownerRequest<Link>(token, { action: "confirm", id: draft.id }); } catch (failure) { throw single ? new UncertainSave() : failure; }
    if (single && !isFreshOneUseLink(saved)) throw new UncertainSave();
    invalidateBookingWorkspaceCache();
    return saved;
  }
  const added = (link: Link) => setWorkspace(current => {
    const next = current && { ...current, links: [...current.links.filter(item => item.id !== link.id), link] };
    if (next && workspaceKey) CacheService.getInstance().set(workspaceKey, next, BOOKING_WORKSPACE_TTL_MS);
    return next;
  });
  const replaced = (link: Link) => setWorkspace(current => {
    const next = current && { ...current, links: current.links.map(item => item.id === link.id ? link : item) };
    if (next && workspaceKey) CacheService.getInstance().set(workspaceKey, next, BOOKING_WORKSPACE_TTL_MS);
    return next;
  });

  /** Preserve the explicit Copy single-use link action. */
  async function copySingleUse(event: Record<string, unknown>) {
    const made = saveLink({ event });
    const copiedLink = copyWhenReady(made.then(linkAddress));
    let link: Link;
    try { link = await made; } catch (failure) {
      // After an uncertain save the list may be missing a link that exists.
      if (failure instanceof UncertainSave) setRevision(value => value + 1);
      throw failure;
    }
    added(link);
    if (await copiedLink) { setCopied(link.id); setNotice(""); } else setNotice("Link created. Use Copy link to share it.");
  }
  async function submitNew(fields: LinkFields) {
    setBusy(true); setFormError(""); setNotice("");
    try {
      const link = await saveLink({
        event: { ...fields, ...(destination ? { destination_account_id: destination.id } : {}) },
        ...(destination && selected?.email ? { expected_destination_email: selected.email } : {}),
      });
      added(link);
      setReadyLink(link);
    } catch (failure) { setFormError(message(failure)); } finally { setBusy(false); }
  }
  async function perform(work: () => Promise<void>) {
    setBusy(true); setRowError(""); setNotice("");
    try { await work(); } catch (failure) { setRowError(message(failure)); } finally { setBusy(false); }
  }
  const copyExisting = (link: Link) => perform(async () => {
    if (await copyWhenReady(Promise.resolve(linkAddress(link)))) setCopied(link.id); else setNotice("Your browser blocked copying. Open the link instead.");
  });
  // Revoking is permanent: the link and the grant behind it stop working for guests, and it can never be reopened.
  // Its ready step goes too, so an address that no longer works can never be copied or shared from the dialog.
  const revoke = (link: Link) => perform(async () => {
    replaced(await saveLink({ id: link.id, event: { is_active: false } }));
    setReadyLink(current => current?.id === link.id ? undefined : current);
  });
  const singleUse = (link: Link) => perform(() => copySingleUse({ ...link.event, is_active: true, max_uses: 1 }));
  const answer = (id: string, action: "approve" | "decline") => perform(async () => {
    await ownerRequest(await getToken.current(), { action, id });
    invalidateBookingWorkspaceCache();
    setRevision(value => value + 1);
  });

  const revokeDialog = <AlertDialog open={Boolean(revoking)} onOpenChange={open => { if (!open) setRevoking(undefined); }}>
    <AlertDialogContent size="sm" data-one-type-scale="16-14-12">
      <AlertDialogHeader>
        <AlertDialogTitle>Revoke this link?</AlertDialogTitle>
        <AlertDialogDescription>Guests will no longer be able to book with it.</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel size="standard">Keep link</AlertDialogCancel>
        <AlertDialogAction size="standard" variant="destructive" onClick={() => { const link = revoking; setRevoking(undefined); if (link) void revoke(link); }}>Revoke link</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;

  const closeDialog = () => {
    setCreating(false);
    setReadyLink(undefined);
    setSharingExisting(false);
  };

  // Existing links, booking requests and the messages about them, shown in the card or inside the dialog.
  const manageBody = <>
    {loadError ? <div className={`flex flex-wrap items-center gap-2 border-t border-[color:var(--app-separator)] px-4 py-3 ${secondary}`}>
      <p role="alert" className="min-w-0 flex-1">{loadError}</p>
      <Button className="rounded-[9px] text-[14px]" variant="outline" size="compact" onClick={() => setRevision(value => value + 1)}>Try again</Button>
    </div> : null}
    {links.length ? <ul aria-label="Your booking links" className="divide-y divide-[color:var(--app-separator)] border-t border-[color:var(--app-separator)]">
      {links.map(link => {
        const shareable = linkIsShareable(link);
        const limit = link.event.max_uses;
        const state = !link.event.is_active ? "Revoked"
          : link.event.expires_at && Date.parse(link.event.expires_at) <= Date.now() ? "Expired"
          : limit && link.uses >= limit ? "Used"
          : limit === 1 ? "Single use" : "";
        return <li key={link.id} className="flex min-w-0 items-center gap-2 px-2 py-3" data-booking-link={link.id}>
          <div className="min-w-0 flex-1">
            <p className="truncate text-one-label font-medium">{link.event.title}</p>
            <p className={`mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-one-caption ${secondary}`}>
              <span className="rounded-full bg-[color:var(--app-neutral-fill)] px-2 py-0.5 text-[12px] font-medium leading-4">{linkSummary(link)}</span>
              {state ? <span>{state}</span> : null}
            </p>
          </div>
          {shareable ? <Button className="shrink-0 rounded-[9px] text-[13px]" variant="outline" size="compact" disabled={busy} aria-label={`Copy link for ${link.event.title}`} onClick={() => void copyExisting(link)}>
            {copied === link.id ? <><Check aria-hidden="true" />Copied</> : "Copy"}
          </Button> : null}
          {link.event.is_active ? <DropdownMenu>
            <DropdownMenuTrigger asChild><Button className="shrink-0 rounded-[9px] text-[14px]" variant="ghost" size="icon-touch" disabled={busy} aria-label={`More actions for ${link.event.title}`} title="More actions"><MoreHorizontal aria-hidden="true" className="size-5" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={6} collisionPadding={16} data-one-type-scale="16-14-12">
              {shareable ? <DropdownMenuItem onSelect={() => { setSharingExisting(true); setReadyLink(link); }}>Share link</DropdownMenuItem> : null}
              {shareable ? <DropdownMenuItem asChild><a href={linkAddress(link)} target="_blank" rel="noopener noreferrer">Open guest page</a></DropdownMenuItem> : null}
              {shareable ? <DropdownMenuItem onSelect={() => void singleUse(link)}>Copy single-use link</DropdownMenuItem> : null}
              <DropdownMenuItem variant="destructive" onSelect={() => setRevoking(link)}>Revoke link</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu> : null}
        </li>;
      })}
    </ul> : null}
    {pending.map(booking => {
      const verifying = booking.status === "creating";
      const guest = booking.untrusted_external_content;
      return <section key={booking.id} aria-label={`Request for ${booking.title}`} className="space-y-2 border-t border-[color:var(--app-separator)] px-4 py-3 [overflow-wrap:anywhere]">
        <p className={`text-one-action font-semibold ${secondary}`}>{verifying ? "Awaiting Calendar confirmation" : "Needs your approval"}</p>
        <p className="font-medium">{booking.title} · {new Date(booking.start_at).toLocaleString()}</p>
        <p>{guest.guest_name} · {guest.guest_email}</p>
        <p>{[guest.guest_notes, ...guest.custom_answers].join(" ")}</p>
        <div className="flex flex-wrap gap-2">
          <Button className="rounded-[9px] text-[14px]" size="compact" disabled={busy} onClick={() => void answer(booking.id, "approve")}>{verifying ? "Check booking" : "Approve"}</Button>
          {!verifying && <Button className="rounded-[9px] text-[14px]" variant="outline" size="compact" disabled={busy} onClick={() => void answer(booking.id, "decline")}>Decline</Button>}
        </div>
      </section>;
    })}
    {rowError ? <p role="alert" className="border-t border-[color:var(--app-separator)] px-4 py-3 text-[color:var(--app-destructive)]">{rowError}</p> : null}
    {notice ? <p role="status" className={`border-t border-[color:var(--app-separator)] px-4 py-3 ${secondary}`}>{notice}</p> : null}
    <span className="sr-only" role="status">{copied ? "Link copied" : ""}</span>
  </>;
  // Exclude the currently displayed ready link from the Manage list inside LinkReady to avoid repeating it.
  const listedLinks = readyLink ? links.filter(item => item.id !== readyLink.id) : links;
  const dialog = (creating || readyLink) ? <BookingLinkDialog busy={busy} error={formError} canCreate={canCreate}
    unavailableMessage={unavailableMessage} link={readyLink} startSharing={sharingExisting}
    manage={variant === "pill" || variant === "banner" ? (listedLinks.length || pending.length || loadError ? manageBody : undefined) : undefined} manageCount={listedLinks.length + pending.length}
    onSubmit={fields => void submitNew(fields)} onClose={closeDialog} onRestoreFocus={() => trigger.current?.focus()} /> : null;

  if (variant === "pill" || variant === "banner") return <>
    <button type="button" aria-haspopup="dialog" disabled={busy} data-calendar-booking-trigger={variant}
      title="Create and manage shareable booking links"
      className={variant === "banner" ? BOOKING_BANNER_CLASS : "inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-[9px] border border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-surface)] px-3.5 text-[14px] font-semibold leading-5 text-[color:var(--app-accent-deep)] [html[data-accent=gold]:not(.dark)_&]:text-[color:color-mix(in_oklab,var(--app-accent-deep)_76%,black)] transition-[background-color,opacity] duration-150 hover:bg-[color:var(--app-accent-surface-strong)] active:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--app-accent)] disabled:opacity-60 dark:text-[color:color-mix(in_srgb,var(--app-accent)_72%,white)]"}
      onClick={event => { trigger.current = event.currentTarget; setFormError(""); setCreating(true); }}>
      <Link2 aria-hidden="true" size={16} strokeWidth={1.75} />Booking links
      {pending.length ? <span className="ml-0.5 grid min-w-5 place-items-center rounded-full bg-[color:var(--app-accent-deep)] [html[data-accent=gold]:not(.dark)_&]:bg-[color:color-mix(in_oklab,var(--app-accent-deep)_76%,black)] dark:bg-[color:color-mix(in_srgb,var(--app-accent-deep)_90%,black)] px-1.5 text-[12px] font-semibold leading-5 text-[color:var(--app-accent-fg)]" aria-label={`${pending.length} booking ${pending.length === 1 ? "request needs" : "requests need"} your approval`}>{pending.length}</span> : null}
    </button>
    <span className="sr-only" role="status">{copied ? "Link copied" : ""}</span>
    {dialog}
    {revokeDialog}
  </>;

  return <SurfaceCard className={BOOKING_CARD_CLASS} data-booking-links>
    <div className="flex items-center gap-3 px-4 py-3.5">
      <span aria-hidden="true" className="grid size-10 shrink-0 place-items-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"><Link2 className="size-5" /></span>
      <div className="min-w-0 flex-1">
        <h2 className="text-one-title font-semibold">Booking Links</h2>
        <p className={`text-one-caption ${secondary}`}>Share a link so guests can book a time</p>
      </div>
      {close ? <Button className="rounded-[9px] text-[14px]" variant="outline" size="compact" onClick={close}>Close</Button> : null}
      <Button className="rounded-[9px] text-[14px]" size="flow" aria-haspopup="dialog" disabled={busy} onClick={event => { trigger.current = event.currentTarget; setFormError(""); setCreating(true); }}><Plus aria-hidden="true" />New link</Button>
    </div>
    {manageBody}
    {dialog}
    {revokeDialog}
  </SurfaceCard>;
}
