"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { InsightsBannerIllustration, InvitationsBannerIllustration, ScheduleBannerIllustration } from "./calendar-banner-illustrations";
import styles from "./calendar-hero-banner.module.css";

export type CalendarBannerKind = "schedule" | "invitations" | "insights";

const ART = { schedule: ScheduleBannerIllustration, invitations: InvitationsBannerIllustration, insights: InsightsBannerIllustration } as const;

export function CalendarHeroBanner({ kind, trailing, children }: { kind: CalendarBannerKind; trailing: ReactNode; children: ReactNode }) {
  const Art = ART[kind];
  return <div className={styles.banner} data-calendar-hero-banner={kind}>
    <Art className={styles.art} />
    {children}
    <div className={styles.trailing}>{trailing}</div>
  </div>;
}

/** The banner's own control (This week, and the like): a 14px semibold blue link with a 44px touch height. */
export function CalendarBannerLink({ children, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "type">) {
  return <button type="button" className={styles.link} {...rest}>{children}</button>;
}

/** The banner's count, as a control: each tap points at the next meeting it counts. */
export function CalendarBannerCount({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return <button type="button" className={styles.count} onClick={onClick}>{children}</button>;
}

export function CalendarBannerHoliday({ name, onClick }: { name: string; onClick: () => void }) {
  return <button type="button" className={styles.holiday} onClick={onClick}><span aria-hidden="true">★</span>{name}</button>;
}

export function CalendarBannerToday({ onClick }: { onClick: () => void }) {
  return <button type="button" className={styles.today} onClick={onClick}>Today</button>;
}

export function CalendarBannerSummary({ headline, detail, note, busy = false }: { headline: ReactNode; detail: ReactNode; note?: ReactNode; busy?: boolean }) {
  return <div className={styles.summary} data-calendar-summary aria-busy={busy || undefined}>
    <h2>{headline}</h2>
    {detail && <p>{detail}</p>}
    {note}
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
