type Props = { className?: string };

const SIZE = { width: 168, height: 92, viewBox: "0 0 180 100", fill: "none", xmlns: "http://www.w3.org/2000/svg", "aria-hidden": true, focusable: false } as const;

function Backdrop() {
  return <>
    <ellipse cx="88" cy="89" rx="51" ry="4" fill="#417c7d" opacity=".12" />
    <circle cx="124" cy="27" r="14" fill="#ffd481" />
    <path d="M24 28Q34 11 61 17T127 21" stroke="#37867f" strokeDasharray="2 4" strokeLinecap="round" />
    <path d="M124 20L154 9L139 21L134 29L133 23Z" fill="#70b9fc" />
    <path d="M154 9L144 29L136 23L134 29L134 21Z" fill="#175fc1" />
  </>;
}

/** Tilted calendar and an overlapping round clock. */
export function ScheduleBannerIllustration({ className }: Props) {
  return <svg {...SIZE} className={className} data-calendar-banner-art="schedule">
    <Backdrop />
    <g transform="translate(12 -1) scale(1.12)">
    <g transform="rotate(-11 58 56)">
      <rect x="27" y="30" width="58" height="54" rx="8" fill="#8FB8A4" />
      <rect x="25" y="26" width="58" height="54" rx="8" fill="#FFFFFF" />
      <path d="M25 34C25 29.58 28.58 26 33 26H75C79.42 26 83 29.58 83 34V40H25V34Z" fill="#337fcf" />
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
    </g>
  </svg>;
}

export function InvitationsBannerIllustration({ className }: Props) {
  return <svg {...SIZE} className={className} data-calendar-banner-art="invitations">
    <ellipse cx="88" cy="87" rx="51" ry="4" fill="#417c7d" opacity=".12" />
    <circle cx="128" cy="32" r="14" fill="#ffd481" />
    <path d="M26 35h10m-5-5v10m108 6h7m-3.5-3.5v7" stroke="white" strokeWidth="3" strokeLinecap="round" />
    <g transform="rotate(-8 80 52)">
      <rect x="44" y="25" width="76" height="60" rx="8" fill="#72ada6" />
      <rect x="44" y="20" width="76" height="60" rx="8" fill="#fffdf6" />
      <path d="M44 40V28Q44 20 52 20H112Q120 20 120 28V40Z" fill="#337fcf" />
      <path d="M59 15v10m44-10v10" stroke="#345586" strokeWidth="4" strokeLinecap="round" />
      <circle cx="73" cy="53" r="7.5" fill="#579cd9" /><circle cx="93" cy="53" r="7" fill="#77b4ee" />
      <path d="M59 72Q60 62 73 62T87 72Z" fill="#579cd9" /><path d="M84 64Q97 57 106 72H90Z" fill="#77b4ee" />
    </g>
    <circle cx="119" cy="67" r="19" stroke="white" strokeWidth="3" fill="#339e88" />
    <path d="M111 67l6 6 11-12" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

/** Tilted spiral notepad and a blue audio waveform. */
export function InsightsBannerIllustration({ className }: Props) {
  return <svg {...SIZE} className={className} data-calendar-banner-art="insights">
    <Backdrop />
    <g transform="translate(7 -4) scale(1.15)">
    <g transform="rotate(-10 56 54)">
      <rect x="28" y="25" width="52" height="60" rx="8" fill="#579c9c" />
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
      <rect x="-24" y="-16" width="48" height="31" rx="9" fill="#337fcf" />
      <path d="M-15 -3V2M-10 -8V7M-5 -5V4M0 -10V9M5 -6V5M10 -8V7M15 -3V2" stroke="#FFFFFF" strokeWidth="2.6" strokeLinecap="round" />
    </g>
    </g>
  </svg>;
}
