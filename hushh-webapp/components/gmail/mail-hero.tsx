"use client";

import { useSyncExternalStore, type ReactNode } from "react";

import { X } from "@/components/icons";
import styles from "./mail-hero.module.css";

type Variant = "overview" | "inbox" | "followups" | "receipts";

function Illustration({ variant }: { variant: Variant }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 180 116" className={styles.art} fill="none">
      <ellipse cx="108" cy="15" rx="76" ry="73" fill="#7daeea" opacity=".16" />
      <ellipse cx="38" cy="115" rx="110" ry="78" fill="#6096d9" opacity=".21" />
      <ellipse cx="87" cy="95" rx="50" ry="4" fill="#254e90" opacity=".13" />
      {variant === "overview" && (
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
      )}
      {variant === "inbox" && (
        <g transform="rotate(-4 88 60)">
          <path d="M50 24q1-6 7-6h62q6 0 7 6l14 38H36Z" fill="#2956aa" />
          <rect x="52" y="27" width="72" height="44" rx="5" fill="white" />
          <path d="m53 30 35 23 35-23" stroke="#639ce6" strokeWidth="3" strokeLinejoin="round" />
          <path d="M36 60h30q3 0 4 4 3 8 18 8t18-8q1-4 4-4h30v24q0 8-8 8H44q-8 0-8-8Z" fill="#376fca" stroke="#c4dcff" strokeWidth="1.5" />
          <circle cx="126" cy="27" r="9.5" fill="#f7b84e" stroke="#f3f8ff" strokeWidth="3" />
        </g>
      )}
      {variant === "followups" && (
        <g transform="rotate(-6 85 60)">
          <rect x="38" y="30" width="82" height="56" rx="8" fill="#376fca" />
          <path d="m42 36 37 27 37-27" stroke="#c4dcff" strokeWidth="3" strokeLinejoin="round" />
          <circle cx="118" cy="74" r="19" fill="white" stroke="#639ce6" strokeWidth="3" />
          <path d="M118 63v12l8 5" stroke="#2956aa" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="122" cy="32" r="9.5" fill="#f7b84e" stroke="#f3f8ff" strokeWidth="3" />
        </g>
      )}
      {variant === "receipts" && (
        <>
          <g transform="rotate(-8 78 61)">
            <rect x="35" y="36" width="91" height="51" rx="8" fill="#315fb3" />
            <path d="M35 52h91" stroke="#183b83" strokeWidth="9" />
            <path d="M43 69h15" stroke="#ffce66" strokeWidth="8" />
            <path d="M43 78h32" stroke="white" strokeWidth="3" strokeDasharray="6 3" />
          </g>
          <g transform="rotate(7 91 52)">
            <path d="M63 23q0-7 7-7h42q7 0 7 7v66l-6-4-5 5-6-5-5 5-6-5-5 5-6-5-5 5-6-5-6 4Z" fill="white" />
            <path d="m85 28 4 4 8-8" stroke="#4aa477" strokeWidth="4" strokeLinecap="round" />
            <path
              d="M71 46h21m12 0h8M71 57h21m12 0h8M71 76h26"
              stroke="#415f9f"
              strokeWidth="3"
              strokeLinecap="round"
            />
            <path d="M71 67h41" stroke="#c6d8fa" strokeWidth="3" strokeDasharray="4 3" />
          </g>
          <circle cx="124" cy="73" r="17" fill="#f4bc50" stroke="#d99b3c" strokeWidth="2" />
          <circle cx="123" cy="72" r="15" stroke="#ffe496" strokeWidth="3" />
          <path
            d="M128 66c-7-5-15 3-5 6s2 11-5 6m5-16v20"
            stroke="#955c16"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        </>
      )}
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

/** Whether Mail shows its banners, one choice for every tab, remembered on this device. */
export function useMailBanner(): [boolean, (on: boolean) => void] {
  return [useSyncExternalStore(subscribe, shown, () => true), showBanner];
}

/** The banner under the Mail tabs: its title (an h2), one action and an optional chip. Every tab gets the same size.
 *  Once dismissed, the title is only read aloud, and `keep` leaves the action and the chip on one plain line. */
export function MailHero({ variant, children, action, chip, keep = false }: {
  variant: Variant;
  children: ReactNode;
  action?: ReactNode;
  chip?: ReactNode;
  keep?: boolean;
}) {
  const [on, show] = useMailBanner();
  if (!on) return (
    <div className={keep ? styles.plain : "sr-only"} data-mail-hero-plain={variant}>
      <div className="sr-only">{children}</div>
      {keep ? <>{action}<div className={styles.chip}>{chip}</div></> : null}
    </div>
  );
  return (
    <div className={styles.hero} data-mail-hero={variant}>
      <Illustration variant={variant} />
      <div className={styles.content}>
        {children}
        {action}
        {chip ? <div className={styles.chip}>{chip}</div> : null}
      </div>
      <button type="button" className={styles.close} aria-label="Hide banner" title="Hide banner" onClick={() => show(false)}><X aria-hidden="true" /></button>
    </div>
  );
}
