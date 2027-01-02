"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { AlertCircleIcon, ChevronRight, LinkIcon, UserCircleIcon, UsersThreeIcon } from "@/components/icons";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { AvatarBubble } from "@hushh/morphy/ui/surface-primitives";
import { ROUTES } from "@/lib/navigation/routes";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  loadLocationChatDirectory,
  peekLocationChatDirectory,
  type LocationChatDirectorySnapshot,
} from "@/lib/agent/location-chat-cache";
import type { MainLocationTarget } from "@/lib/agent/main-chat-location";
import { stripUniqueMaskedPhone } from "@/lib/agent/main-chat-location-conversation";
import { formatLocationDurationLabel } from "@/lib/one-location/duration-copy";
import { isShareableLocationCircle } from "@/lib/one-location/system-circles";
import type { OneLocationCircleSummary, OneLocationRecipient } from "@/lib/one-location/types";
import { cn } from "@/lib/utils";

export type DualModeShareStep = "mode" | "connections" | "circles";

function initialsForName(label: string): string {
  const words = label.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ""}${words[words.length - 1]![0] ?? ""}`.toUpperCase();
}

function renderInHost(node: ReactNode, host?: HTMLElement | null) {
  return host ? createPortal(node, host) : node;
}

function circleSubtitle(circle: OneLocationCircleSummary, allCircles: readonly OneLocationCircleSummary[]): string {
  const count = Number.isFinite(circle.memberCount)
    ? `${circle.memberCount} ${circle.memberCount === 1 ? "member" : "members"}`
    : null;
  const roleLabel = circle.role === "owner" ? "Owner" : "Member";
  const kindLabel =
    circle.customTypeLabel?.trim() ||
    (circle.kind && circle.kind !== "other"
      ? circle.kind.charAt(0).toUpperCase() + circle.kind.slice(1)
      : null);
  const sameNameCount = allCircles.filter(
    (other) => other.name.trim().toLowerCase() === circle.name.trim().toLowerCase(),
  ).length;
  // Always surface role + member count (and kind if helpful or duplicate) so
  // duplicate circles like "Trusted" or lookalikes like "hussh"/"hushh" are unmistakable.
  return [sameNameCount > 1 || kindLabel ? kindLabel : null, roleLabel, count]
    .filter(Boolean)
    .join(" · ");
}

function recipientLabel(person: OneLocationRecipient, allPeople: readonly OneLocationRecipient[]): string {
  const allLabels = allPeople.map((item) => item.displayName);
  const clean = stripUniqueMaskedPhone(person.displayName, allLabels);
  const baseKey = clean.trim().toLowerCase();
  const duplicateName =
    allPeople.filter(
      (item) => stripUniqueMaskedPhone(item.displayName, allLabels).trim().toLowerCase() === baseKey,
    ).length > 1;
  if (duplicateName && person.maskedPhone && !clean.includes(person.maskedPhone)) {
    return `${clean} (${person.maskedPhone})`;
  }
  return clean;
}

export function DualModeShareChooser({
  host,
  ownerId,
  token,
  step,
  requesting = false,
  busy = false,
  allowPublicLink = false,
  locationPosture = "on",
  postureBusy = false,
  onFixPosture,
  onStepChange,
  onSelectTarget,
  onChoosePublicLink,
  onCancel,
}: {
  host?: HTMLElement | null;
  ownerId: string;
  token: string;
  step: DualModeShareStep;
  requesting?: boolean;
  busy?: boolean;
  allowPublicLink?: boolean;
  locationPosture?: "on" | "off" | "paused";
  postureBusy?: boolean;
  onFixPosture?: () => void;
  onStepChange: (next: DualModeShareStep) => void;
  onSelectTarget: (target: MainLocationTarget) => void;
  onChoosePublicLink?: () => void;
  onCancel: () => void;
}) {
  const [directory, setDirectory] = useState<LocationChatDirectorySnapshot | null>(() =>
    peekLocationChatDirectory(ownerId),
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (step === "mode") return;
    const el = containerRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    const frame = window.requestAnimationFrame(() => {
      try {
        el.scrollIntoView({ block: "nearest", behavior: "auto" });
      } catch {
        // Ignore non-browser environments.
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [step]);

  useEffect(() => {
    let active = true;
    const cached = peekLocationChatDirectory(ownerId);
    if (cached) {
      setDirectory(cached);
      return;
    }
    setLoading(true);
    setLoadError(null);
    void loadLocationChatDirectory(ownerId, token)
      .then((snap) => {
        if (active) setDirectory(snap);
      })
      .catch(() => {
        if (active) setLoadError("Couldn’t load your connections right now. You can still type a name below.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ownerId, token]);

  const eligiblePeople = useMemo(() => {
    const raw = (directory?.recipients ?? []).filter((item) => item.userId !== ownerId);
    const eligible = requesting ? raw : raw.filter((item) => item.canReceiveLocation !== false);
    return eligible.length ? eligible : raw;
  }, [directory?.recipients, ownerId, requesting]);

  const effectiveStep: DualModeShareStep =
    requesting && step === "circles" ? "connections" : step;

  const people = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return eligiblePeople;
    return eligiblePeople.filter((item) => item.displayName.toLowerCase().includes(needle));
  }, [eligiblePeople, query]);

  const shareableCircles = useMemo(
    () =>
      (directory?.circles ?? []).filter(
        (circle) =>
          isShareableLocationCircle(circle) &&
          !(typeof circle.memberCount === "number" && circle.memberCount <= 1),
      ),
    [directory?.circles],
  );

  const circles = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return shareableCircles;
    return shareableCircles.filter((circle) => circle.name.toLowerCase().includes(needle));
  }, [shareableCircles, query]);

  const peopleCount = directory ? eligiblePeople.length : undefined;
  const circlesCount = directory ? shareableCircles.length : undefined;

  return renderInHost(
    <div
      ref={containerRef}
      data-testid="location-chat-dual-mode-chooser"
      data-step={effectiveStep}
      className="mt-2.5 w-full max-w-[min(100%,34rem)] space-y-2.5 pb-1"
    >
      {locationPosture !== "on" && !requesting ? (
        <div
          role="status"
          data-testid="location-chat-posture-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-sm"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 text-foreground">
            <AlertCircleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <span>
              {locationPosture === "paused"
                ? "Location updates are paused right now."
                : "Location sharing is currently off in your account."}
            </span>
          </span>
          {onFixPosture ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              isLoading={postureBusy}
              disabled={busy || postureBusy}
              className="min-h-10 rounded-full px-3.5"
              onClick={onFixPosture}
            >
              {locationPosture === "paused" ? "Resume Location" : "Turn on Location"}
            </Button>
          ) : null}
        </div>
      ) : null}

      {effectiveStep === "mode" ? (
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label={requesting ? "Choose who to ask for location" : "Choose how to share your location"}
        >
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            className="min-h-11 gap-2 rounded-full px-4"
            onClick={() => {
              setQuery("");
              onStepChange("connections");
            }}
          >
            <UserCircleIcon className="size-4 shrink-0" aria-hidden="true" />
            <span>From my connections</span>
            {typeof peopleCount === "number" && peopleCount > 0 ? (
              <span className="rounded-full bg-foreground/10 px-1.5 py-0.5 text-[11px] font-medium">
                {peopleCount}
              </span>
            ) : null}
          </Button>

          {!requesting ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              className="min-h-11 gap-2 rounded-full px-4"
              onClick={() => {
                setQuery("");
                onStepChange("circles");
              }}
            >
              <UsersThreeIcon className="size-4 shrink-0" aria-hidden="true" />
              <span>With my circle</span>
              {typeof circlesCount === "number" && circlesCount > 0 ? (
                <span className="rounded-full bg-foreground/10 px-1.5 py-0.5 text-[11px] font-medium">
                  {circlesCount}
                </span>
              ) : null}
            </Button>
          ) : null}

          {!requesting && allowPublicLink && onChoosePublicLink ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              className="min-h-11 gap-2 rounded-full px-4"
              onClick={onChoosePublicLink}
            >
              <LinkIcon className="size-4 shrink-0" aria-hidden="true" />
              <span>Public link</span>
            </Button>
          ) : null}

          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            className="min-h-11 rounded-full px-3 text-muted-foreground"
            onClick={onCancel}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className={cn(ONE_CHAT_MUSE_CARD_CLASSNAME, "space-y-2.5 p-3.5")}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={effectiveStep === "connections" ? "secondary" : "ghost"}
                disabled={busy}
                className="min-h-9 rounded-full px-3 text-xs"
                onClick={() => {
                  setQuery("");
                  onStepChange("connections");
                }}
              >
                Connections{typeof peopleCount === "number" ? ` (${peopleCount})` : ""}
              </Button>
              {!requesting ? (
                <Button
                  type="button"
                  size="sm"
                  variant={effectiveStep === "circles" ? "secondary" : "ghost"}
                  disabled={busy}
                  className="min-h-9 rounded-full px-3 text-xs"
                  onClick={() => {
                    setQuery("");
                    onStepChange("circles");
                  }}
                >
                  Circles{typeof circlesCount === "number" ? ` (${circlesCount})` : ""}
                </Button>
              ) : null}
              {!requesting && allowPublicLink && onChoosePublicLink ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  className="min-h-9 rounded-full px-3 text-xs"
                  onClick={onChoosePublicLink}
                >
                  Public link
                </Button>
              ) : null}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              className="min-h-9 rounded-full px-2.5 text-xs text-muted-foreground"
              onClick={onCancel}
            >
              Cancel
            </Button>
          </div>

          {((effectiveStep === "connections" && eligiblePeople.length > 5) ||
            (effectiveStep === "circles" && shareableCircles.length > 5)) ? (
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={effectiveStep === "connections" ? "Filter connections" : "Filter circles"}
              aria-label={effectiveStep === "connections" ? "Filter connections" : "Filter circles"}
              className="h-9 text-sm"
            />
          ) : null}

          {loading && !directory ? (
            <p role="status" className="py-2 text-sm text-muted-foreground">
              Loading {effectiveStep === "connections" ? "connections" : "circles"}
            </p>
          ) : loadError ? (
            <p role="status" className="py-1 text-sm text-muted-foreground">
              {loadError}
            </p>
          ) : effectiveStep === "connections" ? (
            people.length ? (
              <div
                className="max-h-44 space-y-1 overflow-y-auto pr-1"
                role="list"
                aria-label="Connections"
              >
                {people.map((person) => {
                  const display = recipientLabel(person, directory?.recipients ?? people);
                  return (
                    <button
                      key={person.userId}
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        onSelectTarget({
                          label: display,
                          personUserId: person.userId,
                          detail: "Connection",
                          ...(person.photoUrl ? { photoUrl: person.photoUrl } : {}),
                        })
                      }
                      className={cn(
                        "flex min-h-11 w-full items-center gap-3 rounded-xl border border-transparent px-3 py-2 text-left text-sm transition-colors",
                        "hover:border-[color:var(--app-separator)] hover:bg-muted/60 focus-visible:outline focus-visible:outline-2",
                        "disabled:opacity-60",
                      )}
                    >
                      {person.photoUrl ? (
                        <AvatarBubble
                          userId={person.userId}
                          initials={initialsForName(display)}
                          size={24}
                          imageUrl={person.photoUrl}
                        />
                      ) : (
                        <UserCircleIcon className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      )}
                      <span className="min-w-0 flex-1 break-words font-medium text-foreground">{display}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">Select</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="py-2 text-sm text-muted-foreground">
                {query.trim()
                  ? `No connections matched “${query.trim()}”.`
                  : requesting
                    ? "No connections found yet. Connect with someone first to ask for their location."
                    : "No eligible connections found yet. Connect with someone first to share privately."}
              </p>
            )
          ) : circles.length ? (
            <div
              className="max-h-44 space-y-1 overflow-y-auto pr-1"
              role="list"
              aria-label="Circles"
            >
              {circles.map((circle) => {
                const subtitle = circleSubtitle(circle, directory?.circles ?? circles);
                return (
                  <button
                    key={circle.id}
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      onSelectTarget({
                        label: circle.name,
                        circleId: circle.id,
                        ...(circle.systemKind === "trusted" ? { isTrustedCircle: true } : {}),
                        detail: subtitle || "Circle",
                      })
                    }
                    className={cn(
                      "flex min-h-11 w-full items-center gap-3 rounded-xl border border-transparent px-3 py-2 text-left text-sm transition-colors",
                      "hover:border-[color:var(--app-separator)] hover:bg-muted/60 focus-visible:outline focus-visible:outline-2",
                      "disabled:opacity-60",
                    )}
                  >
                    <UsersThreeIcon className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block break-words font-medium text-foreground">{circle.name}</span>
                      {subtitle ? (
                        <span className="block break-words text-xs text-muted-foreground">{subtitle}</span>
                      ) : null}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">Select</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="py-2 text-sm text-muted-foreground">
              {query.trim() ? `No circles matched “${query.trim()}”.` : "You don’t have any Circles yet."}
            </p>
          )}
        </div>
      )}
    </div>,
    host,
  );
}

export function DualModeDurationPills({
  host,
  options,
  allowUntilStopped = false,
  busy = false,
  onSelect,
  onCancel,
}: {
  host?: HTMLElement | null;
  options: readonly number[];
  allowUntilStopped?: boolean;
  busy?: boolean;
  onSelect: (durationMinutes?: number, durationMode?: "timed" | "until_stopped") => void;
  onCancel: () => void;
}) {
  return renderInHost(
    <div
      data-testid="location-chat-duration-pills"
      className="mt-2.5 flex flex-wrap items-center gap-2"
      role="group"
      aria-label="Choose duration"
    >
      {options.map((minutes) => (
        <Button
          key={minutes}
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          className="min-h-11 rounded-full px-4"
          onClick={() => onSelect(minutes, "timed")}
        >
          {formatLocationDurationLabel(minutes / 60)}
        </Button>
      ))}
      {allowUntilStopped ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          className="min-h-11 rounded-full px-4"
          onClick={() => onSelect(undefined, "until_stopped")}
        >
          Until I stop
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={busy}
        className="min-h-11 rounded-full px-3.5 text-muted-foreground"
        onClick={onCancel}
      >
        Cancel
      </Button>
    </div>,
    host,
  );
}

export function DualModeInlineActions({
  host,
  testId,
  ariaLabel,
  children,
}: {
  host?: HTMLElement | null;
  testId?: string;
  ariaLabel?: string;
  children: ReactNode;
}) {
  return renderInHost(
    <div
      data-testid={testId}
      role={ariaLabel ? "group" : undefined}
      aria-label={ariaLabel}
      className="mt-2.5 flex flex-wrap items-center gap-2"
    >
      {children}
    </div>,
    host,
  );
}

export function DualModeChoicePills({
  host,
  targets,
  startIndex = 0,
  busy = false,
  allowPublicLink = false,
  canOfferPublicFallback = false,
  canOfferConnectionsFallback = false,
  emptyCircle,
  primaryActions,
  statusNotice,
  onSelectTarget,
  onChoosePublicLink,
  onChooseConnections,
  onCancel,
}: {
  host?: HTMLElement | null;
  targets: readonly MainLocationTarget[];
  startIndex?: number;
  busy?: boolean;
  allowPublicLink?: boolean;
  canOfferPublicFallback?: boolean;
  canOfferConnectionsFallback?: boolean;
  emptyCircle?: { id: string; name: string };
  primaryActions?: ReactNode;
  statusNotice?: ReactNode;
  onSelectTarget: (target: MainLocationTarget) => void;
  onChoosePublicLink?: () => void;
  onChooseConnections?: () => void;
  onCancel: () => void;
}) {
  if (targets.length > 0) {
    return renderInHost(
      <div
        data-testid="location-chat-choice-pills"
        className={cn(ONE_CHAT_MUSE_CARD_CLASSNAME, "mt-2 flex flex-col gap-1.5 p-[10px] text-left")}
        role="group"
        aria-label="Choose a match"
      >
        <strong className="block px-0.5 pb-0.5 text-sm font-semibold text-foreground">
          Choose a match
        </strong>
        {targets.map((target, idx) => (
          <button
            key={target.personUserId ?? target.circleId ?? target.grantId ?? target.requestId ?? `${target.label}-${idx}`}
            type="button"
            disabled={busy}
            onClick={() => onSelectTarget(target)}
            className={cn(
              "group relative flex min-h-[max(44px,2.75rem)] w-full cursor-pointer items-center justify-between gap-3 overflow-hidden rounded-[8px] border border-dashed border-muted-foreground/55 bg-transparent px-3 py-2.5 text-left text-sm text-foreground/90 transition-[color,background-color,border-color,opacity,transform] motion-reduce:transition-none",
              "[@media(hover:hover)_and_(pointer:fine)]:hover:border-foreground/50 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-foreground/[0.04]",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent)] active:enabled:opacity-85 disabled:pointer-events-none disabled:opacity-60",
            )}
          >
            <span className="flex min-w-0 flex-1 items-center gap-3">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] text-xs font-semibold tabular-nums text-foreground">
                {startIndex + idx + 1}
              </span>
              {target.photoUrl ? (
                <AvatarBubble
                  userId={target.personUserId}
                  initials={initialsForName(target.label)}
                  size={28}
                  imageUrl={target.photoUrl}
                />
              ) : null}
              <span className="min-w-0 flex-1">
                <span className="block break-words font-medium leading-5 text-foreground">{target.label}</span>
                {target.detail ? (
                  <span className="block break-words text-xs text-muted-foreground">{target.detail}</span>
                ) : null}
              </span>
            </span>
            <ChevronRight
              className="h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-0.5 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-[color:var(--app-accent-deep)]"
              aria-hidden
            />
            <MaterialRipple variant="none" effect="glass" disabled={busy} />
          </button>
        ))}
        <div className="flex justify-end pt-0.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            className="min-h-9 rounded-full px-3 text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={onCancel}
          >
            Cancel
          </Button>
        </div>
      </div>,
      host,
    );
  }

  const showPublicFallback = Boolean(allowPublicLink && canOfferPublicFallback && onChoosePublicLink);

  if (!primaryActions && !showPublicFallback && !canOfferConnectionsFallback && !emptyCircle) {
    return null;
  }

  return renderInHost(
    <div
      data-testid="location-chat-unknown-recipient-fallbacks"
      className="mt-2.5 flex flex-wrap items-center gap-2"
      role="group"
      aria-label="Alternative sharing options"
    >
      {primaryActions}
      {emptyCircle ? (
        <Button
          asChild
          size="sm"
          variant="default"
          className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-center gap-2 rounded-full px-4"
        >
          <Link href={`${ROUTES.ONE_LOCATION}?tab=people&action=circle&circleId=${encodeURIComponent(emptyCircle.id)}`}>
            <UsersThreeIcon className="size-4 shrink-0" aria-hidden="true" />
            <span className="break-words text-center">Add members to {emptyCircle.name}</span>
          </Link>
        </Button>
      ) : null}
      {canOfferConnectionsFallback && onChooseConnections ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          className="min-h-11 gap-2 rounded-full px-4"
          onClick={onChooseConnections}
        >
          <UserCircleIcon className="size-4 shrink-0" aria-hidden="true" />
          <span>Pick from my connections</span>
        </Button>
      ) : null}
      {showPublicFallback ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          className="min-h-11 gap-2 rounded-full px-4"
          onClick={onChoosePublicLink}
        >
          <LinkIcon className="size-4 shrink-0" aria-hidden="true" />
          <span>Create temporary public link</span>
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={busy}
        className="min-h-11 rounded-full px-3.5 text-muted-foreground"
        onClick={onCancel}
      >
        Cancel
      </Button>
      {showPublicFallback ? (
        <p className="w-full text-xs text-muted-foreground">
          Anyone with a temporary public link can see your live location until it ends.
        </p>
      ) : null}
      {statusNotice}
    </div>,
    host,
  );
}
