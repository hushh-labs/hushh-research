"use client";

/**
 * Morphy UX surface primitives.
 *
 * Promoted from the One Location redesign (the reference implementation for
 * app-surface polish). Every component here is prop-driven and stateless
 * w.r.t. business logic. Typography matches the app-wide system: titles use
 * `font-semibold` + the semantic Tailwind size scale (mapped to the Apple-HIG
 * --foundation-* tokens) with the default body font — exactly like
 * SurfaceCardTitle — so features composing these look identical everywhere.
 *
 * Accent usage flows through the --app-accent family (iOS Blue default,
 * Molten Gold under html[data-accent="gold"]). Never hardcode accent hexes.
 */

import { openPersonProfilePreview } from "@/lib/connections/person-profile-preview";

import type { ReactNode } from "react";
import Image from "next/image";
import { AlertTriangle, ChevronRight, ShieldCheck } from "@/components/icons";

import { cn } from "@/lib/utils";
import {
  ACCENT_HOVER_BORDER,
  ACCENT_ICON_BUBBLE,
  AVATAR_BUBBLE,
  CARD_SURFACE,
  SCREEN_EYEBROW,
  MUTED_TEXT,
  PILL_LIVE,
  PILL_NEUTRAL,
  PILL_PENDING,
  PILL_READY,
  SCREEN_TITLE,
  SECTION_TITLE,
  SUBCARD_SURFACE,
  TRUST_SURFACE,
  WARNING_SURFACE,
} from "../tokens/surfaces";

/* ------------------------------------------------------------------ */
/* Header                                                             */
/* ------------------------------------------------------------------ */

/** Full-screen focused task-flow header (no local tabs in flows). */
export function TaskFlowHeader({
  eyebrow,
  title,
  description,
  onBack,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  onBack?: () => void;
}) {
  return (
    <header className="space-y-1.5">
      {onBack || eyebrow ? (
        <div className="flex items-center gap-2">
          {onBack ? (
            <button
              type="button"
              onClick={onBack}
              className="-ml-1 flex h-11 w-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
              aria-label="Back"
            >
              <ChevronRight className="h-5 w-5 rotate-180" />
            </button>
          ) : null}
          {eyebrow ? (
            <p className={cn(SCREEN_EYEBROW, "shrink-0 whitespace-nowrap")}>
              {eyebrow}
            </p>
          ) : null}
        </div>
      ) : null}
      <h1 className={SCREEN_TITLE}>{title}</h1>
      {description ? (
        <p className="ui-text-page-subtitle">{description}</p>
      ) : null}
    </header>
  );
}

/* ------------------------------------------------------------------ */
/* Generic building blocks                                            */
/* ------------------------------------------------------------------ */

export function StatusPill({
  tone = "neutral",
  children,
  className,
}: {
  tone?: "ready" | "pending" | "live" | "neutral";
  children: ReactNode;
  className?: string;
}) {
  const palette =
    tone === "ready"
      ? PILL_READY
      : tone === "pending"
        ? PILL_PENDING
        : tone === "live"
          ? PILL_LIVE
          : PILL_NEUTRAL;
  return (
    <span
      className={cn(
        "ui-text-status inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[13px] leading-[18px]",
        palette,
        className,
      )}
    >
      {tone === "live" ? (
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
      ) : null}
      {children}
    </span>
  );
}

export function AvatarBubble({
  userId,
  personRef,
  initials,
  size = 36,
  imageUrl,
}: {
  userId?: string | null;
  personRef?: string | null;
  initials: string;
  size?: number;
  imageUrl?: string | null;
}) {
  const interactive = Boolean(userId || personRef);
  const Root = interactive ? "button" : "span";
  return (
    <Root
      className={cn(AVATAR_BUBBLE, "relative overflow-hidden")}
      style={{
        width: size,
        height: size,
      }}
      type={interactive ? "button" : undefined}
      aria-hidden={interactive ? undefined : true}
      aria-label={interactive ? "View person profile" : undefined}
      onClick={interactive ? event => { event.preventDefault(); event.stopPropagation(); openPersonProfilePreview({ userId, personRef }, event.currentTarget); } : undefined}
    >
      {initials}
      {imageUrl ? (
        <Image
          src={imageUrl}
          alt=""
          fill
          sizes={`${size}px`}
          unoptimized
          className="object-cover"
          onError={(event) => event.currentTarget.remove()}
        />
      ) : null}
    </Root>
  );
}

export function SectionCard({
  title,
  description,
  action,
  children,
  className,
}: {
  title?: string;
  description?: string;
  action?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn(CARD_SURFACE, "p-4", className)}
      data-ui-role="grouped-card"
    >
      {(title || action) && (
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            {title ? <h2 className={SECTION_TITLE}>{title}</h2> : null}
            {description ? (
              <p className={cn(MUTED_TEXT, "mt-0.5")}>{description}</p>
            ) : null}
          </div>
          {action ? <div className="shrink-0">{action}</div> : null}
        </div>
      )}
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Privacy status                                                     */
/* ------------------------------------------------------------------ */

export function PrivacyStatusCard({
  isSharing,
  headline,
  lines,
}: {
  isSharing: boolean;
  headline: string;
  lines: string[];
}) {
  return (
    <section className={cn(CARD_SURFACE, "p-5")}>
      <div className="flex items-center gap-3">
        <span
          className={cn(
            "flex h-11 w-11 items-center justify-center rounded-full",
            isSharing
              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
              : ACCENT_ICON_BUBBLE,
          )}
        >
          <ShieldCheck className="h-6 w-6" />
        </span>
        <div className="min-w-0">
          <p className="ui-text-row-label-emphasized">{headline}</p>
          {lines.map((line) => (
            <p key={line} className={MUTED_TEXT}>
              {line}
            </p>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Trust / warning banners                                            */
/* ------------------------------------------------------------------ */

export function TrustNoteCard({
  title,
  description,
}: {
  title?: string;
  description: string;
}) {
  return (
    <div className={cn(TRUST_SURFACE, "flex gap-3 p-3.5")}>
      <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
      <div>
        {title ? <p className="ui-text-row-label-emphasized">{title}</p> : null}
        <p className={MUTED_TEXT}>{description}</p>
      </div>
    </div>
  );
}

export function WarningCard({
  title,
  description,
  tone = "warning",
}: {
  title: string;
  description: string;
  tone?: "warning" | "neutral";
}) {
  return (
    <div
      className={cn(
        tone === "neutral"
          ? "rounded-[var(--app-card-radius-compact,16px)] bg-[color:var(--app-neutral-fill)] text-[color:var(--app-primary-label)]"
          : WARNING_SURFACE,
        "flex gap-3 p-3.5",
      )}
    >
      <AlertTriangle
        className={cn(
          "mt-0.5 h-4 w-4 shrink-0",
          tone === "neutral" && "text-[color:var(--app-accent)]",
        )}
      />
      <div>
        <p className="ui-text-row-label-emphasized">{title}</p>
        <p className="ui-text-row-description">{description}</p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Empty state                                                        */
/* ------------------------------------------------------------------ */

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-ui-role="grouped-card"
      className={cn(
        SUBCARD_SURFACE,
        "flex flex-col items-center gap-2 p-6 text-center",
        className,
      )}
    >
      {icon ? <div className="text-muted-foreground">{icon}</div> : null}
      <p className="ui-text-headline">{title}</p>
      {description ? <p className={MUTED_TEXT}>{description}</p> : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Quick-path row (hub navigation)                                    */
/* ------------------------------------------------------------------ */

export function QuickPathRow({
  icon,
  title,
  description,
  badge,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  badge?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        SUBCARD_SURFACE,
        ACCENT_HOVER_BORDER,
        "flex w-full items-center gap-3 p-3.5 text-left transition-colors",
      )}
    >
      <span
        className={cn(
          "flex h-9 w-9 items-center justify-center rounded-full",
          ACCENT_ICON_BUBBLE,
        )}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="ui-text-row-label-emphasized block">{title}</span>
        <span className={cn(MUTED_TEXT, "block")}>{description}</span>
      </span>
      {badge ? (
        <StatusPill tone="live" className="shrink-0">
          {badge}
        </StatusPill>
      ) : null}
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
    </button>
  );
}
