/**
 * The three Calendar hero illustrations (Schedule, Invitations, Insights).
 *
 * Inline vectors: no network fetch, no decode step, so they paint in the same frame as the
 * banner they sit in. They share one backdrop (sage aura, sun, dashed paper-plane trail,
 * sparkles) and differ only in the object in front: a calendar and clock, an open envelope
 * with a checkmark, or a spiral notepad with an audio waveform.
 */

type Props = { className?: string };

const SIZE = { width: 168, height: 92, viewBox: "0 0 180 100", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": true, focusable: false } as const;

/** Sun, dashed trail, paper plane and sparkles, shared by all three. `sunX` follows the artwork each tab was drawn with. */
function Backdrop({ auraX, sunX }: { auraX: number; sunX: number }) {
  return <>
    <circle cx={auraX} cy="48" r="46" fill="#C0E4C9" fillOpacity="0.72" />
    <circle cx="106" cy="42" r="24" fill="#CBEAD1" fillOpacity="0.65" />
    <circle cx={sunX} cy="30" r="13.5" fill="#F8C87A" />
    <path d="M8 31C22 18 46 14 68 25C86 34 106 34 123 23" stroke="#2D7D63" strokeWidth="1.6" strokeLinecap="round" strokeDasharray="3.5 4" />
    <g transform="translate(118 8) rotate(-4)">
      <path d="M0 12L28 0L18 25L12 16L0 12Z" fill="#1C6CE6" />
      <path d="M28 0L12 16L13.5 23.5L18 19L28 0Z" fill="#0F4DB5" />
      <path d="M28 0L8 14.5L12 16L28 0Z" fill="#5A9CF8" />
    </g>
    <path d="M16 38L17.4 41.6L21 43L17.4 44.4L16 48L14.6 44.4L11 43L14.6 41.6L16 38Z" fill="#FFFFFF" />
    <path d="M153 45L154.5 49L158.5 50.5L154.5 52L153 56L151.5 52L147.5 50.5L151.5 49L153 45Z" fill="#FFFFFF" />
  </>;
}

/** Tilted calendar and an overlapping round clock. */
export function ScheduleBannerIllustration({ className }: Props) {
  return <svg {...SIZE} className={className} data-calendar-banner-art="schedule">
    <Backdrop auraX={52} sunX={108} />
    <g transform="rotate(-11 58 56)">
      <rect x="27" y="30" width="58" height="54" rx="8" fill="#8FB8A4" />
      <rect x="25" y="26" width="58" height="54" rx="8" fill="#FFFFFF" />
      <path d="M25 34C25 29.58 28.58 26 33 26H75C79.42 26 83 29.58 83 34V40H25V34Z" fill="#1866E6" />
      <rect x="37" y="20" width="5.5" height="12" rx="2.75" fill="#1E3C72" />
      <rect x="65" y="20" width="5.5" height="12" rx="2.75" fill="#1E3C72" />
      <rect x="33" y="46" width="8.5" height="8.5" rx="2" fill="#A6C4B8" />
      <rect x="46" y="46" width="8.5" height="8.5" rx="2" fill="#A6C4B8" />
      <rect x="59" y="46" width="8.5" height="8.5" rx="2" fill="#A6C4B8" />
      <rect x="70" y="46" width="6.5" height="8.5" rx="2" fill="#C9DDD5" />
      <rect x="33" y="59" width="8.5" height="8.5" rx="2" fill="#A6C4B8" />
      <rect x="45.5" y="58.5" width="9.5" height="9.5" rx="2.2" fill="#F5A65B" />
      <path d="M48 63.3L49.7 65L53 61.5" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="59" y="59" width="8.5" height="8.5" rx="2" fill="#A6C4B8" />
      <rect x="33" y="70" width="8.5" height="5.5" rx="1.8" fill="#C9DDD5" />
      <rect x="46" y="70" width="8.5" height="5.5" rx="1.8" fill="#C9DDD5" />
    </g>
    <g transform="translate(88 64)">
      <circle cx="2" cy="3" r="19" fill="#92BAA6" fillOpacity="0.6" />
      <circle cx="0" cy="0" r="19" fill="#2E448E" />
      <circle cx="0" cy="0" r="14.5" fill="#FFFFFF" />
      <circle cx="0" cy="-10.5" r="1.3" fill="#94A3B8" />
      <circle cx="10.5" cy="0" r="1.3" fill="#94A3B8" />
      <circle cx="0" cy="10.5" r="1.3" fill="#94A3B8" />
      <circle cx="-10.5" cy="0" r="1.3" fill="#94A3B8" />
      <path d="M-5.5 -4.5L0 0L6.5 -6" stroke="#2E448E" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="0" cy="0" r="2.2" fill="#F5A65B" />
    </g>
  </svg>;
}

/** Tilted open envelope with an invitation, and an emerald checkmark badge. */
export function InvitationsBannerIllustration({ className }: Props) {
  return <svg {...SIZE} className={className} data-calendar-banner-art="invitations">
    <Backdrop auraX={54} sunX={109} />
    <g transform="rotate(-11 58 58)">
      <path d="M24 44L54 22L84 44V82H24V44Z" fill="#1C3F7A" />
      <rect x="31" y="31" width="46" height="36" rx="4" fill="#FFFFFF" />
      <rect x="37" y="38" width="16" height="4.2" rx="2.1" fill="#F5A65B" />
      <rect x="37" y="46" width="33" height="3.2" rx="1.6" fill="#A9C3D8" />
      <rect x="37" y="52.5" width="26" height="3.2" rx="1.6" fill="#C3D6E5" />
      <path d="M24 44L54 65L24 82V44Z" fill="#7FB2F7" />
      <path d="M84 44L54 65L84 82V44Z" fill="#639FF4" />
      <path d="M24 82L54 57L84 82H24Z" fill="#1B6BE6" />
      <rect x="24" y="80" width="60" height="3" rx="1.5" fill="#134DB0" fillOpacity="0.45" />
    </g>
    <g transform="translate(89 65)">
      <circle cx="0" cy="0" r="17.5" fill="#FFFFFF" />
      <circle cx="0" cy="0" r="14" fill="#0F8B63" />
      <path d="M-5.5 0.5L-1.5 4.5L6.5 -4.5" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    </g>
  </svg>;
}

/** Tilted spiral notepad and a blue audio waveform. */
export function InsightsBannerIllustration({ className }: Props) {
  return <svg {...SIZE} className={className} data-calendar-banner-art="insights">
    <Backdrop auraX={54} sunX={109} />
    <g transform="rotate(-10 56 54)">
      <rect x="28" y="25" width="52" height="60" rx="8" fill="#23407B" />
      <rect x="31" y="22" width="52" height="60" rx="8" fill="#FFFFFF" />
      <rect x="36" y="16" width="4.2" height="11" rx="2.1" fill="#23407B" />
      <rect x="44.5" y="16" width="4.2" height="11" rx="2.1" fill="#23407B" />
      <rect x="53" y="16" width="4.2" height="11" rx="2.1" fill="#23407B" />
      <rect x="61.5" y="16" width="4.2" height="11" rx="2.1" fill="#23407B" />
      <rect x="70" y="16" width="4.2" height="11" rx="2.1" fill="#23407B" />
      <rect x="39" y="34" width="22" height="4.5" rx="2.25" fill="#F5A65B" />
      <rect x="39" y="44" width="35" height="3.2" rx="1.6" fill="#92B8AA" />
      <rect x="39" y="51.5" width="32" height="3.2" rx="1.6" fill="#92B8AA" />
      <rect x="39" y="59" width="24" height="3.2" rx="1.6" fill="#A9C7BC" />
      <rect x="39" y="66.5" width="20" height="3.2" rx="1.6" fill="#C2D8D0" />
    </g>
    <g transform="translate(92 64) rotate(8)">
      <rect x="-24" y="-14" width="48" height="32" rx="9" fill="#134DB0" />
      <rect x="-24" y="-16" width="48" height="31" rx="9" fill="#1C6CE6" />
      <path d="M-15 -3V2M-10 -8V7M-5 -5V4M0 -10V9M5 -6V5M10 -8V7M15 -3V2" stroke="#FFFFFF" strokeWidth="2.6" strokeLinecap="round" />
    </g>
  </svg>;
}
