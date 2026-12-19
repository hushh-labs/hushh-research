"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { InsightsBannerIllustration, InvitationsBannerIllustration, ScheduleBannerIllustration } from "./calendar-banner-illustrations";
import styles from "./calendar-hero-banner.module.css";

export type CalendarBannerKind = "schedule" | "invitations" | "insights";

const ART = { schedule: ScheduleBannerIllustration, invitations: InvitationsBannerIllustration, insights: InsightsBannerIllustration } as const;

/**
 * The sage-mint hero at the top of every Calendar tab: the tab's illustration on the left, its one control on the
 * right, and whatever the tab says about itself underneath. It is drawn from static markup, never from data, so it
 * is on screen in the first frame; only the figures inside it wait for their reads.
 */
export function CalendarHeroBanner({ kind, trailing, children }: { kind: CalendarBannerKind; trailing?: ReactNode; children?: ReactNode }) {
  const Art = ART[kind];
  return <div className={styles.banner} data-calendar-hero-banner={kind}>
    <div className={styles.top}>
      <Art className={styles.art} />
      {trailing ? <div className={styles.trailing}>{trailing}</div> : null}
    </div>
    {children}
  </div>;
}

/** The banner's own control (This week, and the like): a 14px semibold blue link with a 44px touch height. */
export function CalendarBannerLink({ children, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "type">) {
  return <button type="button" className={styles.link} {...rest}>{children}</button>;
}

/** What the tab says about itself: a 16px headline over a 12px line. */
export function CalendarBannerSummary({ headline, detail, busy = false }: { headline: ReactNode; detail: ReactNode; busy?: boolean }) {
  return <div className={styles.summary} aria-busy={busy || undefined}>
    <h2 className={styles.headline}>{headline}</h2>
    <p className={styles.detail}>{detail}</p>
  </div>;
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
