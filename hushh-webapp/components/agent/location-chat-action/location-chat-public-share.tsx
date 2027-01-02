"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { LocationChatActionCard } from "./location-chat-action-card";
import { LocationChatSend } from "./location-chat-send";
import { DualModeDurationPills } from "./location-chat-dual-mode-controls";
import { chatLocationPermissionIssue, LocationChatPermissionRecovery, type ChatLocationPermissionIssue } from "./location-chat-permission";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";
import {
  isLocationProposalDismissed,
  markLocationProposalDismissed,
  markLocationProposalSettled,
  readLocationProposalSettlement,
  type LocationProposalSettlement,
} from "@/lib/agent/location-chat-cache-store";
import { subscribeToOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";
import { formatPublicInviteDisplayUrl, publicInviteUrlLabel } from "@/lib/one-location/public-invite-url";
import { OneLocationService } from "@/lib/one-location/service";
import { formatLocationClockTime, locationDurationReply, locationReviewDecision } from "@/lib/agent/main-chat-location-conversation";
import { formatLocationDurationLabel } from "@/lib/one-location/duration-copy";
import { useLocationConversationTurn, type LocationConversationProps } from "./use-location-conversation-turn";
import type { OneLocationPublicInvite, OneLocationState, PlainLocationPoint } from "@/lib/one-location/types";

const PUBLIC_MINUTES = [15, 30, 60, 120];
const PUBLIC_LINK_MAX_HOURS = 2;
const PUBLIC_LINK_MAX_MINUTES = PUBLIC_LINK_MAX_HOURS * 60;

function activeLink(state: OneLocationState, ownerId: string) {
  return state.publicInvites?.find((entry) => entry.ownerUserId === ownerId && entry.status === "active" &&
    Boolean(entry.expiresAt && Date.parse(entry.expiresAt) > Date.now())) ?? null;
}

export function LocationChatPublicShare({ sendHost, token, ownerId, proposalId, allowReview = true, explicitPublicScope = true, initialHours, linkLabel, intendedAudience, loadState, capture, renderPoint, messageForError, onChanged, onBack, onCancelled, onSharePrivately, onFinished, onDurationChange, onConversationText, onConversationReply }: {
  sendHost?: HTMLElement | null;
  token: string;
  ownerId: string;
  proposalId?: string;
  allowReview?: boolean;
  /** True only when the owner explicitly requested a public location link by name. */
  explicitPublicScope?: boolean;
  initialHours?: number;
  linkLabel?: string;
  intendedAudience?: string;
  loadState: () => Promise<OneLocationState>;
  capture: () => Promise<PlainLocationPoint>;
  renderPoint: (point: PlainLocationPoint) => ReactNode;
  messageForError: (error: unknown) => string;
  onChanged: () => void;
  onBack: () => void;
  onCancelled?: () => void;
  onSharePrivately?: () => void;
  onFinished?: (finished: boolean) => void;
  onDurationChange?: (minutes: number) => void;
} & LocationConversationProps) {
  const now = useCoarseClock(15_000);
  const [invite, setInvite] = useState<OneLocationPublicInvite | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [point, setPoint] = useState<PlainLocationPoint | null>(null);
  const [minutes, setMinutes] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [permissionIssue, setPermissionIssue] = useState<ChatLocationPermissionIssue>(null);
  const [feedback, setFeedback] = useState<string>();
  const [cancelled, setCancelled] = useState(() =>
    Boolean(proposalId && isLocationProposalDismissed(ownerId, proposalId)),
  );
  const [settledReceipt, setSettledReceipt] = useState<LocationProposalSettlement | null>(() =>
    proposalId ? readLocationProposalSettlement(ownerId, proposalId) : null,
  );
  const [copyError, setCopyError] = useState<string>();
  const cancelledRef = useRef(cancelled);
  cancelledRef.current = cancelled;
  const inFlight = useRef(false);
  const runVersion = useRef(0);

  useEffect(() => {
    if (!proposalId) return;
    const persisted = readLocationProposalSettlement(ownerId, proposalId);
    if (persisted) {
      setSettledReceipt((prev) => prev ?? persisted);
    }
  }, [ownerId, proposalId]);

  function cancelShare() {
    cancelledRef.current = true;
    runVersion.current += 1;
    inFlight.current = false;
    if (proposalId) {
      markLocationProposalDismissed(ownerId, proposalId);
    }
    setCancelled(true);
    setBusy(false);
    setPoint(null);
    setError(undefined);
    onCancelled?.();
  }

  useEffect(() => {
    if (!allowReview && proposalId && readLocationProposalSettlement(ownerId, proposalId)) {
      setLoaded(true);
      return;
    }
    let current = true;
    const refresh = () => {
      void loadState().then((state) => {
        if (!current) return;
        setInvite(activeLink(state, ownerId));
        setLoaded(true);
      }).catch(() => {
        if (current) setError("Couldn’t load your public links. Try again.");
      });
    };
    refresh();
    const unsubscribe = subscribeToOneLocationStateChanges((event) => {
      if (event.userId === ownerId) refresh();
    });
    window.addEventListener("focus", refresh);
    return () => {
      current = false;
      runVersion.current += 1;
      unsubscribe();
      window.removeEventListener("focus", refresh);
    };
  }, [allowReview, loadState, ownerId, proposalId]);

  async function run(effect: (isCurrent: () => boolean) => Promise<void>) {
    if (inFlight.current || cancelledRef.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    setFeedback(undefined);
    setPermissionIssue(null);
    const version = runVersion.current;
    const isCurrent = () => version === runVersion.current && !cancelledRef.current;
    try { await effect(isCurrent); }
    catch (caught) {
      if (!isCurrent()) return;
      setError(messageForError(caught));
      setPermissionIssue(chatLocationPermissionIssue(caught));
    }
    finally {
      inFlight.current = false;
      if (isCurrent()) setBusy(false);
    }
  }

  const active = invite?.status === "active" && Boolean(invite.expiresAt && Date.parse(invite.expiresAt) > now);
  const rawLabel = invite?.linkLabel?.trim() || linkLabel?.trim() || undefined;
  const rawAudience = invite?.intendedAudience?.trim() || intendedAudience?.trim() || undefined;
  const parsedFor = !rawAudience && rawLabel ? /^(.+?)\s+for\s+([A-Za-z][A-Za-z0-9' -]{0,40})$/i.exec(rawLabel) : null;
  const effectiveLinkLabel = parsedFor ? parsedFor[1]!.trim() : rawLabel;
  const effectiveIntendedAudience = rawAudience || (parsedFor ? parsedFor[2]!.trim() : undefined);
  async function publish(
    location: PlainLocationPoint,
    durationMinutes: number,
    isCurrent: () => boolean,
    explicitlyConfirmed: boolean,
  ) {
    if (!isCurrent() || cancelledRef.current) return;
    if (explicitPublicScope !== true || allowReview !== true || explicitlyConfirmed !== true) {
      throw new Error("A public location link requires an explicit public-link request and confirmation.");
    }
    if (!Number.isFinite(durationMinutes) || durationMinutes < 15 || durationMinutes > PUBLIC_LINK_MAX_MINUTES) {
      throw new Error(`Choose a public link duration between 15 minutes and ${PUBLIC_LINK_MAX_HOURS} hours.`);
    }
    const existing = activeLink(await loadState(), ownerId);
    if (!isCurrent() || cancelledRef.current) return;
    if (existing) { setInvite(existing); setPoint(null); return; }
    const capturedAt = Date.parse(location.capturedAt);
    if (!Number.isFinite(capturedAt) || Math.abs(Date.now() - capturedAt) > 10 * 60_000) {
      setPoint(null);
      throw new Error("The location is out of date. Ask me for a fresh link.");
    }
    const created = await OneLocationService.createPublicInvite({
      vaultOwnerToken: token,
      durationHours: durationMinutes / 60,
      locationSnapshot: location,
      ...(effectiveLinkLabel ? { linkLabel: effectiveLinkLabel } : {}),
      ...(effectiveIntendedAudience ? { intendedAudience: effectiveIntendedAudience } : {}),
    });
    if (!isCurrent()) return;
    const nextInvite = { ...created.invite, publicUrl: created.publicUrl };
    const createdExpiryClock = nextInvite.expiresAt
      ? formatLocationClockTime(nextInvite.expiresAt)
      : "";
    const createdLabelBit = effectiveLinkLabel ? ` “${effectiveLinkLabel}”` : "";
    const createdAudienceBit = effectiveIntendedAudience ? ` for ${effectiveIntendedAudience}` : "";
    const receiptTitle = effectiveLinkLabel ? `Public link: ${effectiveLinkLabel}` : "Public location link";
    const receiptStatus = `Your public location link${createdLabelBit}${createdAudienceBit} is active${createdExpiryClock ? ` until ${createdExpiryClock}` : ""}. Anyone with the link can see your location until it expires.`;
    if (proposalId) {
      markLocationProposalSettled(ownerId, proposalId, {
        title: receiptTitle,
        status: receiptStatus,
      });
    }
    setSettledReceipt({ title: receiptTitle, status: receiptStatus, settledAt: Date.now() });
    setInvite(nextInvite);
    setPoint(null);
    onConversationText?.(receiptStatus);
    onChanged();
  }
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [durationCapNotice, setDurationCapNotice] = useState<string | undefined>(() =>
    initialHours !== undefined && initialHours > PUBLIC_LINK_MAX_HOURS
      ? `Public links run for up to ${PUBLIC_LINK_MAX_HOURS} hours (${formatLocationDurationLabel(initialHours)} was adjusted to ${PUBLIC_LINK_MAX_HOURS} hours). For longer sharing up to 8 hours, share privately with a connection or Circle.`
      : undefined,
  );
  const hours = minutes === undefined ? (initialHours !== undefined ? Math.min(PUBLIC_LINK_MAX_HOURS, Math.max(0.25, initialHours)) : undefined) : minutes / 60;
  const validHours = hours !== undefined && hours >= 0.25 && hours <= PUBLIC_LINK_MAX_HOURS;
  useEffect(() => {
    onFinished?.(Boolean(active || cancelled || settledReceipt));
  }, [active, cancelled, onFinished, settledReceipt]);
  const expiryClockLabel = active && invite?.expiresAt
    ? formatLocationClockTime(invite.expiresAt)
    : "";
  const labelBit = effectiveLinkLabel ? ` “${effectiveLinkLabel}”` : "";
  const audienceBit = effectiveIntendedAudience ? ` for ${effectiveIntendedAudience}` : "";
  const text = !explicitPublicScope ? "Public location links are only created when you explicitly ask for a public link."
    : cancelled ? "Cancelled. No public link was created."
    : active ? `Your public location link${labelBit}${audienceBit} is active${expiryClockLabel ? ` until ${expiryClockLabel}` : ""}. Anyone with the link can see your location until it expires.`
      : settledReceipt ? settledReceipt.status
        : error ? `${error}${validHours ? " Tap Try again to retry." : ""}` : busy ? "Preparing your public location link" : !loaded ? "Checking your public links"
          : validHours ? `${durationCapNotice ? `${durationCapNotice} ` : ""}Create a public link${labelBit}${audienceBit} to your location for ${formatLocationDurationLabel(hours)}? Anyone who has it can see your location. Tap Create public link to confirm, or Cancel.`
            : `How long should the public link last? Choose between 15 minutes and ${PUBLIC_LINK_MAX_HOURS} hours.`;
  useLocationConversationTurn({ onConversationReply, onConversationText }, text, (reply) => {
    if (!explicitPublicScope || !loaded || active || cancelled || settledReceipt || busy || inFlight.current) return false;
    const decision = locationReviewDecision(reply, true);
    if (decision === "cancel") { cancelShare(); return true; }
    const requested = locationDurationReply(reply);
    if (requested !== undefined) {
      if (requested > PUBLIC_LINK_MAX_HOURS) {
        setMinutes(PUBLIC_LINK_MAX_MINUTES);
        onDurationChange?.(PUBLIC_LINK_MAX_MINUTES);
        setDurationCapNotice(
          `Public links cap at ${PUBLIC_LINK_MAX_HOURS} hours (${formatLocationDurationLabel(requested)} is over the public-link limit). Set to ${PUBLIC_LINK_MAX_HOURS} hours, or share privately with a Circle for up to 8 hours.`,
        );
        setError(undefined);
        return true;
      }
      setMinutes(Math.max(15, Math.round(requested * 60)));
      onDurationChange?.(Math.max(15, Math.round(requested * 60)));
      setDurationCapNotice(undefined);
      setError(undefined);
      return true;
    }
    if (!validHours || decision !== "confirm") return false;
    return { tap: error ? "Try again" : "Create public link" };
  });
  if (onConversationText) {
    // A public bearer link belongs on the unlocked device, outside transcript and model memory.
    const url = active && invite?.publicUrl ? publicInviteUrlLabel(invite.publicUrl) : "";
    const displayUrl = url ? formatPublicInviteDisplayUrl(url) : "";
    const urlBar = url ? (
      <div className={`${ONE_CHAT_MUSE_CARD_CLASSNAME} mt-2 flex flex-wrap items-center gap-2 px-3.5 py-2.5 text-xs`}>
        <a
          aria-label="Open your location link"
          className="min-w-0 flex-1 break-words font-mono text-primary underline"
          href={url}
          title={displayUrl}
          target="_blank"
          rel="noreferrer"
        >
          {displayUrl}
        </a>
        {expiryClockLabel ? (
          <span className="shrink-0 text-muted-foreground">Expires {expiryClockLabel}</span>
        ) : null}
        <button
          type="button"
          className="shrink-0 rounded-full border border-border/70 bg-background/80 px-3 py-1 text-xs font-medium text-foreground hover:bg-background"
          onClick={() => {
            setCopyError(undefined);
            if (!navigator.clipboard?.writeText) {
              setCopyError("Copy unavailable in this browser. Select the link above.");
              return;
            }
            void navigator.clipboard.writeText(url).then(() => {
              setCopiedUrl(true);
              window.setTimeout(() => setCopiedUrl(false), 2000);
            }).catch(() => {
              setCopyError("Could not copy automatically. Select the link above.");
            });
          }}
        >
          {copiedUrl ? "Copied" : "Copy link"}
        </button>
        {copyError ? <span className="w-full text-[11px] text-destructive">{copyError}</span> : null}
      </div>
    ) : null;
    return <>
      {explicitPublicScope && !active && !cancelled && !settledReceipt && loaded && !validHours ? (
        <DualModeDurationPills
          host={sendHost}
          options={PUBLIC_MINUTES}
          busy={busy}
          onSelect={(durationMinutes) => {
            if (!durationMinutes) return;
            setMinutes(durationMinutes);
            onDurationChange?.(durationMinutes);
            setDurationCapNotice(undefined);
            setError(undefined);
          }}
          onCancel={cancelShare}
        />
      ) : null}
      {explicitPublicScope && !active && !cancelled && !settledReceipt && loaded && validHours ? (
        <>
          <LocationChatSend
            host={sendHost}
            label={error ? "Try again" : "Create public link"}
            busy={busy}
            onSend={() => {
              void run(async (current) => publish(await capture(), hours * 60, current, true));
            }}
            onCancel={cancelShare}
          />
          {durationCapNotice && onSharePrivately ? (
            <div className="mt-2">
              <button
                type="button"
                className="rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                onClick={onSharePrivately}
              >
                {effectiveIntendedAudience
                  ? `Share privately with ${effectiveIntendedAudience} instead`
                  : "Share privately instead (up to 8h)"}
              </button>
            </div>
          ) : null}
        </>
      ) : null}
      {!active && !cancelled && settledReceipt ? (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: settledReceipt.title ?? (effectiveLinkLabel ? `Public link: ${effectiveLinkLabel}` : "Public location link"),
            status: settledReceipt.status,
          }}
        />
      ) : null}
      {urlBar ? (sendHost ? createPortal(urlBar, sendHost) : urlBar) : null}
      {permissionIssue ? <LocationChatPermissionRecovery issue={permissionIssue} /> : null}
    </>;
  }
  if (cancelled) {
    return <LocationChatActionCard model={{
      phase: "result",
      title: "Public location link",
      status: "Cancelled. No public link was created.",
    }} />;
  }
  if (!active && settledReceipt) {
    return <LocationChatActionCard model={{
      phase: "result",
      title: settledReceipt.title ?? (effectiveLinkLabel ? `Public link: ${effectiveLinkLabel}` : "Public location link"),
      status: settledReceipt.status,
    }} />;
  }
  if (!explicitPublicScope || (!allowReview && !active)) {
    return null;
  }
  if (active && invite) {
    const url = invite.publicUrl ? publicInviteUrlLabel(invite.publicUrl) : "";
    const displayUrl = url ? formatPublicInviteDisplayUrl(url) : "";
    const activeFacts = [
      ...(effectiveLinkLabel ? [{ label: "Name", value: effectiveLinkLabel }] : []),
      ...(effectiveIntendedAudience ? [{ label: "Intended for", value: effectiveIntendedAudience }] : []),
      ...(displayUrl ? [{ label: "Link URL", value: displayUrl }] : []),
    ];
    return <LocationChatActionCard model={{
      phase: "active", title: effectiveLinkLabel ? `Public link: ${effectiveLinkLabel}` : "Public location link",
      endAt: invite.expiresAt, status: feedback ?? "Anyone with the link can see this location",
      ...(activeFacts.length ? { facts: activeFacts } : {}),
      actions: url ? [
        { id: "copy", label: "Copy link" },
        ...(typeof navigator.share === "function" ? [{ id: "share", label: "Share link", variant: "primary" as const }] : []),
      ] : [], canStop: true, error,
    }} busy={busy} onRecover={(action, event) => {
      if (!event.nativeEvent.isTrusted || !url) return;
      void run(async (isCurrent) => {
        if (action === "share") {
          try { await navigator.share({ title: "My location", url }); }
          catch (caught) { if (!(caught instanceof DOMException && caught.name === "AbortError")) throw caught; }
        } else {
          await navigator.clipboard.writeText(url);
          if (isCurrent()) setFeedback("Link copied");
        }
      });
    }} onStop={(event) => {
      if (!event.nativeEvent.isTrusted) return;
      void run(async (isCurrent) => {
        await OneLocationService.revokePublicInvite({ vaultOwnerToken: token, inviteId: invite.id });
        onChanged();
        if (!isCurrent()) return;
        setInvite(null);
        setFeedback("Public link stopped");
      });
    }} />;
  }
  if (!loaded) return <LocationChatActionCard model={{
    phase: "recovery", title: "Public location link", description: error ?? "Checking your public links",
    actions: error ? [{ id: "retry", label: "Try again", variant: "primary" }, { id: "back", label: "Back" }] : [],
  }} busy={busy} onRecover={(action) => {
    if (action === "back") { onBack(); return; }
    void run(async (isCurrent) => {
      const state = await loadState();
      if (isCurrent()) { setInvite(activeLink(state, ownerId)); setLoaded(true); }
    });
  }} />;
  const defaultMinutes = initialHours ? Math.round(initialHours * 60) : 60;
  const validDefault = defaultMinutes > PUBLIC_LINK_MAX_MINUTES ? PUBLIC_LINK_MAX_MINUTES : defaultMinutes >= 15 ? defaultMinutes : 60;
  const reviewFacts = [
    ...(effectiveLinkLabel ? [{ label: "Name", value: effectiveLinkLabel }] : []),
    ...(effectiveIntendedAudience ? [{ label: "Intended for", value: effectiveIntendedAudience }] : []),
    ...(point && minutes ? [{ label: "Duration", value: `${minutes} minutes` }] : []),
  ];
  return <><LocationChatActionCard model={{
    phase: "review", title: effectiveLinkLabel ? `Public link: ${effectiveLinkLabel}` : "Public location link", mode: "live",
    description: feedback ?? (durationCapNotice
      ? `${durationCapNotice} Anyone with the link can see your live location until it expires.`
      : "Anyone with the link can see your live location until it expires. You can stop sharing at any time."),
    dismissLabel: "Cancel", confirmLabel: point ? "Create public link" : "Preview location",
    ...(reviewFacts.length ? { facts: reviewFacts } : {}),
    ...(!(point && minutes) ? {
      duration: { kind: "duration" as const, minutes: validDefault, options: [...new Set([...PUBLIC_MINUTES, validDefault])].sort((a, b) => a - b) },
    } : {}), error,
  }} busy={busy} onDismiss={cancelShare} map={point ? renderPoint(point) : undefined} onConfirm={(input, event) => {
    if (!event.nativeEvent.isTrusted || cancelledRef.current || !explicitPublicScope || !allowReview) return;
    void run(async (isCurrent) => {
      if (!point) {
        const requestedMinutes = input.durationMinutes ?? validDefault;
        onDurationChange?.(requestedMinutes);
        const position = await capture();
        if (isCurrent()) { setMinutes(requestedMinutes); setPoint(position); }
        return;
      }
      await publish(point, minutes ?? validDefault, isCurrent, true);
    });
  }} /><LocationChatPermissionRecovery issue={permissionIssue} /></>;
}
