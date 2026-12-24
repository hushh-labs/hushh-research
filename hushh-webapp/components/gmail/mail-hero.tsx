import type { ReactNode } from "react";
import styles from "./mail-hero.module.css";

type Variant = "overview" | "followups" | "receipts";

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
      {variant === "followups" && (
        <>
          <path
            d="M41 31h56q10 0 10 10v22q0 9-10 9H58L44 83V72q-11 0-11-9V41q0-10 8-10"
            transform="rotate(-6 70 53)"
            fill="#205eb6"
          />
          <circle cx="47" cy="47" r="7" fill="#ffce73" />
          <path d="m61 44 29-3m-28 10 18-2" stroke="white" strokeWidth="3.5" strokeLinecap="round" />
          <path d="M60 54h54v28H79L67 92V82H60q-4 0-4-4V58q0-4 4-4" fill="white" />
          <path d="m64 68 12-9v5q12-1 16 13-7-8-16-6v5Z" fill="#427fc8" />
          <circle cx="119" cy="67" r="25" fill="#fffaf4" stroke="#173e71" strokeWidth="5" />
          <path
            d="M119 54v13l11 5M119 46v3m0 36v3M98 67h3m36 0h3"
            stroke="#254876"
            strokeWidth="2.8"
            strokeLinecap="round"
          />
          <path
            d="M136 34q6 2 10 9m-8-16q10 3 15 13"
            stroke="#f09e32"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <circle cx="119" cy="67" r="3" fill="#f09e32" />
        </>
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

export function MailHero({ variant, children }: { variant: Variant; children: ReactNode }) {
  return (
    <div className={styles.hero} data-mail-hero={variant}>
      <Illustration variant={variant} />
      <div className={styles.content}>{children}</div>
    </div>
  );
}
