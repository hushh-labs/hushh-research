"use client";

import { useSyncExternalStore, type ReactNode } from "react";

import { X } from "@/components/icons";
import styles from "./mail-hero.module.css";

function Illustration() {
  return (
    <svg aria-hidden="true" viewBox="0 0 180 116" className={styles.art} fill="none">
      <ellipse cx="108" cy="15" rx="76" ry="73" fill="#7daeea" opacity=".16" />
      <ellipse cx="38" cy="115" rx="110" ry="78" fill="#6096d9" opacity=".21" />
      <ellipse cx="87" cy="95" rx="50" ry="4" fill="#254e90" opacity=".13" />
      <g transform="rotate(-7 85 61)">
        <path d="M39 47 77 23Q86 18 93 23L127 47V86H39Z" fill="#2956aa" />
        <rect x="50" y="27" width="68" height="49" rx="5" fill="white" />
        <circle cx="63" cy="39" r="5" fill="#72a6ee" />
        <path stroke="#345ca0" strokeWidth="3" strokeLinecap="round" d="M74 37h27" />
        <path stroke="#bbd1ed" strokeWidth="2.5" strokeLinecap="round" d="M74 43h19M60 51h46M60 57h38" />
        <path d="m39 47 44 27 44-27v36q0 7-7 7H46q-7 0-7-7Z" fill="#639ce6" />
        <path
          d="M40 86 78 62q5-4 10 0l38 24q-1 4-7 4H47q-5 0-7-4"
          fill="#376fca"
          stroke="#c4dcff"
          strokeWidth="1.5"
        />
        <circle cx="124" cy="36" r="9.5" fill="#f7b84e" stroke="#f3f8ff" strokeWidth="3" />
        <path d="M36 35l-7-6m5 10h-9" stroke="#4579c5" strokeWidth="2.5" strokeLinecap="round" />
      </g>
    </svg>
  );
}

const KEY = "hushh:mail-banner";
const listeners = new Set<() => void>();
let chosen: boolean | null = null;
const shown = () => {
  if (chosen === null) try { chosen = window.localStorage.getItem(KEY) !== "hidden"; } catch { chosen = true; }
  return chosen;
};
const showBanner = (on: boolean) => {
  chosen = on;
  try { window.localStorage.setItem(KEY, on ? "shown" : "hidden"); } catch { /* The choice still holds until the page closes. */ }
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Whether the Overview shows its banner, remembered on this device. */
export function useMailBanner(): [boolean, (on: boolean) => void] {
  return [useSyncExternalStore(subscribe, shown, () => true), showBanner];
}

/** What a list says above its controls: its title (an h2), one action and an optional note, on one plain line.
 *  A note that is null is still to come, and its room is kept. */
export function MailLine({ variant, children, action, chip }: { variant: "inbox" | "followups" | "receipts"; children: ReactNode; action?: ReactNode; chip?: ReactNode }) {
  return (
    <div className={styles.line} data-mail-line={variant}>
      <div>{children}{chip === undefined ? null : <div className={styles.note}>{chip}</div>}</div>
      {action}
    </div>
  );
}

/** The Overview's banner: its title (an h2), one action and an optional chip.
 *  Once dismissed, the title is only read aloud, and `keep` leaves the action and the chip on one plain line. */
export function MailHero({ children, action, chip, keep = false }: {
  children: ReactNode;
  action?: ReactNode;
  chip?: ReactNode;
  keep?: boolean;
}) {
  const [on, show] = useMailBanner();
  if (!on) return (
    <div className={keep ? styles.plain : "sr-only"} data-mail-hero-plain="overview">
      <div className="sr-only">{children}</div>
      {keep ? <>{action}<div className={styles.chip}>{chip}</div></> : null}
    </div>
  );
  return (
    <div className={styles.hero} data-mail-hero="overview">
      <Illustration />
      <div className={styles.content}>
        {children}
        {action}
        {chip ? <div className={styles.chip}>{chip}</div> : null}
      </div>
      <button type="button" className={styles.close} aria-label="Hide banner" title="Hide banner" onClick={() => show(false)}><X aria-hidden="true" /></button>
    </div>
  );
}
