/**
 * Vector illustrations for the Insights page. Plain SVG, no raster, no external path: they scale
 * on every screen density and cannot break when an image fails to load.
 */

type Size = { size?: number; className?: string };

/** A notepad with a pencil. Used on the Notes tile. */
export function CalendarNotesIllustration({ size = 62, className }: Size) {
  return <svg className={className} width={size} height={size} viewBox="0 0 80 80" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
    <path d="M12.5 18.5V25.5M9 22H16" stroke="#111827" strokeWidth="2.3" strokeLinecap="round" />
    <path d="M64.5 47.5V54.5M61 51H68" stroke="#111827" strokeWidth="2.3" strokeLinecap="round" />
    <g transform="rotate(-10 34 42)">
      <rect x="19" y="19" width="34" height="45" rx="6.5" fill="#0066FF" stroke="#111827" strokeWidth="2.3" strokeLinejoin="round" />
      <rect x="15" y="16" width="34" height="45" rx="6.5" fill="#FFFFFF" stroke="#111827" strokeWidth="2.3" strokeLinejoin="round" />
      <path d="M21 12.5V19.5M26.5 12.5V19.5M32 12.5V19.5M37.5 12.5V19.5M43 12.5V19.5" stroke="#111827" strokeWidth="2.3" strokeLinecap="round" />
      <rect x="21" y="25" width="22" height="4.2" rx="2.1" fill="#5AC8FA" />
      <path d="M22 35.5H39.5" stroke="#1F2937" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M22 42.5H37" stroke="#1F2937" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M22 49.5H31.5" stroke="#1F2937" strokeWidth="2.5" strokeLinecap="round" />
    </g>
    <g transform="translate(57 38) rotate(33)">
      <path d="M-5.2 -20C-5.2 -22.6 -3.1 -24.6 0 -24.6C3.1 -24.6 5.2 -22.6 5.2 -20V-14.5H-5.2V-20Z" fill="#FF453A" stroke="#111827" strokeWidth="2.2" strokeLinejoin="round" />
      <rect x="-5.2" y="-14.5" width="10.4" height="4" fill="#E2E8F0" stroke="#111827" strokeWidth="2.1" strokeLinejoin="round" />
      <rect x="-5.2" y="-10.5" width="10.4" height="23.5" fill="#FFB000" stroke="#111827" strokeWidth="2.2" strokeLinejoin="round" />
      <line x1="0" y1="-10" x2="0" y2="12.5" stroke="#111827" strokeWidth="1.6" />
      <path d="M-5.2 13L0 23.5L5.2 13H-5.2Z" fill="#FDE68A" stroke="#111827" strokeWidth="2.2" strokeLinejoin="round" />
      <path d="M-2.2 19L0 23.5L2.2 19H-2.2Z" fill="#111827" />
    </g>
  </svg>;
}

/** A video camera with a record light and a sound wave. Used on the Recordings tile. */
export function CalendarRecordingsIllustration({ size = 62, className }: Size) {
  return <svg className={className} width={Math.round(size * 64 / 62)} height={size} viewBox="0 0 86 80" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
    <path d="M13.5 18.5V25.5M10 22H17" stroke="#111827" strokeWidth="2.3" strokeLinecap="round" />
    <path d="M68.5 55.5V62.5M65 59H72" stroke="#111827" strokeWidth="2.3" strokeLinecap="round" />
    <g transform="rotate(-7 43 41)">
      <path d="M55 34L69.5 25.5C71.2 24.5 73.2 25.7 73.2 27.6V52.4C73.2 54.3 71.2 55.5 69.5 54.5L55 46V34Z" fill="#0066FF" stroke="#111827" strokeWidth="2.3" strokeLinejoin="round" />
      <rect x="19" y="26.5" width="40" height="31" rx="8.5" fill="#0066FF" stroke="#111827" strokeWidth="2.3" strokeLinejoin="round" />
      <rect x="15" y="23" width="40" height="31" rx="8.5" fill="#FFFFFF" stroke="#111827" strokeWidth="2.3" strokeLinejoin="round" />
      <rect x="20.5" y="28.5" width="29" height="20" rx="4.5" fill="#60C7FF" />
      <path d="M26 37.5V39.5" stroke="#111827" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M30 34.5V42.5" stroke="#111827" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M34.5 31.5V45.5" stroke="#111827" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M39 34V43" stroke="#111827" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M43.5 35.5V41.5" stroke="#111827" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="52.5" cy="24" r="8.2" fill="#FFFFFF" stroke="#111827" strokeWidth="2.3" />
      <circle cx="52.5" cy="24" r="4.8" fill="#FF3B30" />
    </g>
  </svg>;
}

/** One's quiet face: a round yellow badge with a finger to its lips. Marks what One noticed, unprompted. */
export function OneShushBadge({ size = 48, className }: Size) {
  return <svg className={className} width={size} height={size} viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
    <defs>
      <radialGradient id="one-shush-face" cx="50%" cy="38%" r="68%">
        <stop offset="0" stopColor="#FFE27A" />
        <stop offset="1" stopColor="#F5A91C" />
      </radialGradient>
    </defs>
    <circle cx="24" cy="24" r="22" fill="url(#one-shush-face)" />
    <circle cx="24" cy="24" r="21.4" stroke="#D98B06" strokeOpacity=".35" strokeWidth="1.2" />
    <path d="M13.5 17.2C15.2 15.8 17.7 15.6 19.7 16.7M34.5 17.2C32.8 15.8 30.3 15.6 28.3 16.7" stroke="#7A4A06" strokeWidth="1.8" strokeLinecap="round" />
    <ellipse cx="17.6" cy="21.4" rx="2" ry="2.5" fill="#3B2503" />
    <ellipse cx="30.4" cy="21.4" rx="2" ry="2.5" fill="#3B2503" />
    <path d="M18.5 33.5C21.4 35.2 26.6 35.2 29.5 33.5" stroke="#7A4A06" strokeWidth="1.8" strokeLinecap="round" />
    <rect x="21" y="25" width="6" height="15" rx="3" fill="#FFD35C" stroke="#C97F05" strokeWidth="1.5" />
    <path d="M22.7 28.5V31" stroke="#C97F05" strokeWidth="1.2" strokeLinecap="round" />
  </svg>;
}
