import type { ReactNode } from "react";

/**
 * The meeting window's row icons, in the same two tones as the guests pair: the shape in ink,
 * one part in the accent blue.
 */
function TwoTone({ size = 20, children }: { size?: number; children: ReactNode }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}

const accent = { stroke: "var(--app-accent)" } as const;

export function MeetingCalendarIcon({ size }: { size?: number }) {
  return <TwoTone size={size}>
    <rect x="3.5" y="4.5" width="17" height="16" rx="3" />
    <path d="M8 2.8v3.4M16 2.8v3.4M3.5 9h17" />
    <path style={accent} d="M8.6 12.9l1.4-1v5.6M13.2 13.2c.3-1.7 3-1.7 3 .1 0 1.2-2 2.3-3 4.1h3.1" />
  </TwoTone>;
}

export function MeetingVideoIcon({ size }: { size?: number }) {
  return <TwoTone size={size}>
    <rect x="2.5" y="6" width="13" height="12" rx="3" />
    <path style={accent} d="M15.5 10.4 21.5 7v10l-6-3.4" />
  </TwoTone>;
}

export function MeetingBellIcon({ size }: { size?: number }) {
  return <TwoTone size={size}>
    <path d="M6 10.2a6 6 0 0 1 12 0c0 4 1.3 5.4 2 6.3H4c.7-.9 2-2.3 2-6.3z" />
    <path style={accent} d="M10 19.6a2 2 0 0 0 4 0" />
  </TwoTone>;
}

export function MeetingCopyIcon({ size }: { size?: number }) {
  return <TwoTone size={size}>
    <path d="M15.5 8.5v-3a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3" />
    <rect style={accent} x="8.5" y="8.5" width="12" height="12" rx="2.5" />
  </TwoTone>;
}

/** Plain, so it takes the white of the other banner buttons rather than the app-wide red. */
export function MeetingBinIcon({ size = 15 }: { size?: number }) {
  return <TwoTone size={size}>
    <path d="M4 6.5h16M9.5 6.5V4.8a1.3 1.3 0 0 1 1.3-1.3h2.4a1.3 1.3 0 0 1 1.3 1.3v1.7M6 6.5l1 12.2a2 2 0 0 0 2 1.8h6a2 2 0 0 0 2-1.8l1-12.2M10 10.5v6M14 10.5v6" />
  </TwoTone>;
}
