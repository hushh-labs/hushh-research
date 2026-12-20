"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { InsightsBannerIllustration, InvitationsBannerIllustration, ScheduleBannerIllustration } from "./calendar-banner-illustrations";
import styles from "./calendar-hero-banner.module.css";

export type CalendarBannerKind = "schedule" | "invitations" | "insights";

const ART = { schedule: ScheduleBannerIllustration, invitations: InvitationsBannerIllustration, insights: InsightsBannerIllustration } as const;

/**
 * The sage-mint hero at the top of every Calendar tab: the tab's illustration on the left, optional
 * center Pacifico summary, its one control on the right, and whatever the tab says about itself underneath.
 * Drawn from static markup so it renders on frame 1; only the figures wait for their reads.
 */
export function CalendarHeroBanner({ kind, center, trailing, children }: { kind: CalendarBannerKind; center?: ReactNode; trailing?: ReactNode; children?: ReactNode }) {
  const Art = ART[kind];
  return <div className={styles.banner} data-calendar-hero-banner={kind}>
    <div className={styles.top} data-has-center={center ? "true" : undefined}>
      <Art className={styles.art} />
      {center ? <div className={styles.center}>{center}</div> : null}
      {trailing ? <div className={styles.trailing}>{trailing}</div> : null}
    </div>
    {children}
  </div>;
}

/** The banner's own control (This week, and the like): a 14px semibold blue link with a 44px touch height. */
export function CalendarBannerLink({ children, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "type">) {
  return <button type="button" className={styles.link} {...rest}>{children}</button>;
}

/**
 * Pacifico script banner headline matching the approved Calendar hero design:
 * crimson handwritten top line with a curved hand-drawn SVG underline + two 4-point crimson sparkles,
 * paired with a dark forest-slate Pacifico second line directly beneath.
 */
export function CalendarBannerHeadline({
  headline,
  detail,
  busy = false,
  align = "start",
}: {
  headline: ReactNode;
  detail: ReactNode;
  busy?: boolean;
  align?: "start" | "center";
}) {
  return <div className={styles.summary} data-align={align} data-calendar-pacifico-banner aria-busy={busy || undefined}>
    <h2 className={styles.headline}>
      <span className={styles.headlineWrap}>
        <span className={styles.headlineText}>{headline}</span>
        <svg className={styles.sparkles} viewBox="0 0 28 24" fill="none" aria-hidden="true">
          <path d="M11 1.5L12.7 7.3L18.5 9L12.7 10.7L11 16.5L9.3 10.7L3.5 9L9.3 7.3L11 1.5Z" fill="currentColor" />
          <path d="M22 12L23.1 15.6L26.7 16.7L23.1 17.8L22 21.4L20.9 17.8L17.3 16.7L20.9 15.6L22 12Z" fill="currentColor" />
        </svg>
        <svg className={styles.underline} viewBox="0 0 140 12" preserveAspectRatio="none" fill="none" aria-hidden="true">
          <path d="M3 9.5C38 2.5 96 1.5 137 6.5" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
        </svg>
      </span>
    </h2>
    <p className={styles.detail}>{detail}</p>
  </div>;
}

/** What the tab says about itself: Pacifico headline over a Pacifico detail line. */
export function CalendarBannerSummary({ headline, detail, busy = false }: { headline: ReactNode; detail: ReactNode; busy?: boolean }) {
  return <CalendarBannerHeadline headline={headline} detail={detail} busy={busy} align="start" />;
}

/**
 * A figure inside the summary. While its read is still on the way it holds its width with a quiet inline bar, so the
 * line neither jumps when the number lands nor swaps the whole banner for a grey block.
 */
export function CalendarBannerFigure({ value }: { value: number | null }) {
  return value === null
    ? <span className={styles.pending} role="status" aria-label="Checking">{"\u00a0\u00a0"}</span>
    : <>{value}</>;
}
