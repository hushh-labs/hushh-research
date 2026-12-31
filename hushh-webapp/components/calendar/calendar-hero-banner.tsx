"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { type InvitationBadge, InsightsBannerIllustration, InvitationsBannerIllustration, ScheduleBannerIllustration } from "./calendar-banner-illustrations";
import styles from "./calendar-hero-banner.module.css";

type BannerProps = { trailing: ReactNode; children: ReactNode } & (
  | { kind: "schedule"; date: string }
  | { kind: "invitations"; badge: InvitationBadge }
  | { kind: "insights" }
);

export function CalendarHeroBanner(props: BannerProps) {
  const { kind, trailing, children } = props;
  return <div className={styles.banner} data-calendar-hero-banner={kind}>
    <div className={styles.mast}>
      {props.kind === "schedule" ? <ScheduleBannerIllustration date={props.date} />
        : props.kind === "invitations" ? <InvitationsBannerIllustration badge={props.badge} /> : <InsightsBannerIllustration />}
      {children}
      {trailing && <div className={styles.trailing}>{trailing}</div>}
    </div>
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

/**
 * The banner's words. While a count is still being read the headline says what the page is ("Meetings") and the
 * detail says it is checking: never a placeholder box where the number will be.
 */
export function CalendarBannerSummary({ headline, detail, note, busy = false }: { headline: ReactNode; detail: ReactNode; note?: ReactNode; busy?: boolean }) {
  return <div className={styles.summary} data-calendar-summary aria-busy={busy || undefined}>
    <h2 data-one-type-role="title">{headline}</h2>
    {detail && <p role={busy ? "status" : undefined}>{detail}</p>}
    {note}
  </div>;
}
