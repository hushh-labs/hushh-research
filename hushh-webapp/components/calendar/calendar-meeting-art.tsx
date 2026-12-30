"use client";

import { useId } from "react";

// Each pen stroke is centered on x=0 with a 28-unit cap height.
const numerals = [
  "M.5 0c-14 0-14 28-1 28C13.5 28 13.5 0 .5 0Z",
  "M-6 7Q-2 4 1 0L.5 28M-5 28q6-.6 11 0",
  "M-9 6C-5-4 10-1 9 6c0 7-12 13-18 22q8-1 19 0",
  "M-8 3C-6-1 8-2 8 5c0 5-6 8-11 8 12-2 17 14 3 15q-7 0-10-4",
  "M3 0Q-2 8-10 19q9-.6 20-1M5 7 4.5 28",
  "M8 0Q1 .7-7 .5L-8 13C-3 9 9 9 9 18c0 11-12 13-18 7",
  "M6 0C-2 1-10 12-9 21c1 10 17 10 18-1S-3 9-8 17",
  "M-9 1Q0 0 9 .5C4 8-1 18-3 28",
  "M0 13C-17 6-3-4 5 1c7 4 2 9-5 12S-10 19-9 23c2 8 19 6 18-2q0-4-9-8Z",
  "M8 10C6 18-9 19-9 9c0-11 16-12 17-2 1 8-4 18-14 21",
] as const;

function CalendarDay({ day }: { day: number }) {
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const digits = String(day);
  // Keep the original spacing of “30”, tightening pairs with a narrow 1.
  const advance = digits.includes("1") ? 21 : 24.5;
  return (
    <g data-meeting-day={day} transform="translate(89 97) skewX(-14)" strokeWidth="var(--team-sync-digit, 2.4px)">
      {Array.from(digits, (digit, i) => {
        const x = 21.25 + (i - (digits.length - 1) / 2) * advance;
        return <path key={i} transform={`translate(${x} 0)`} d={numerals[Number(digit)]} vectorEffect="non-scaling-stroke" />;
      })}
    </g>
  );
}

export function CalendarTeamSync({ day }: { day: number }) {
  const id = useId();
  const glow = `url(#${id})`;
  const paper = "var(--team-sync-paper, #fffef9)";
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 540 148"
      width="100%"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block", height: "auto", maxWidth: "none", flex: "none" }}
      color="var(--team-sync-ink, #1d231e)"
    >
      <defs>
        <linearGradient id={id} x1="5%" y1="64%" x2="98%" y2="38%">
          <stop stopColor="#ffda0b" />
          <stop offset=".33" stopColor="#ffdf39" />
          <stop offset=".78" stopColor="#ffc4d1" />
          <stop offset="1" stopColor="#ffc4ec" />
        </linearGradient>
      </defs>
      <g fill="none" stroke="currentColor" strokeWidth="var(--team-sync-stroke, 1.12px)" strokeLinecap="round" strokeLinejoin="round">
        <path d="M53 137h434" vectorEffect="non-scaling-stroke" />
        <path d="M93 137 112 64h47l17 73Z" fill="#ffc3e8" vectorEffect="non-scaling-stroke" />
        <path d="M73 137q-5 0-4-5l16-63q1-5 6-5h68l-18 73Z" fill={paper} vectorEffect="non-scaling-stroke" />
        <path d="m80 84 5-15q1-5 6-5h68l-5 20Z" fill={glow} vectorEffect="non-scaling-stroke" />
        <g transform="translate(93 74) skewX(-14)" fill={paper}>
          <rect y="-16" width="5" height="16" rx="2.5" vectorEffect="non-scaling-stroke" />
          <rect x="21" y="-16" width="5" height="16" rx="2.5" vectorEffect="non-scaling-stroke" />
          <rect x="42" y="-16" width="5" height="16" rx="2.5" vectorEffect="non-scaling-stroke" />
        </g>
        <CalendarDay day={day} />
        <path d="M61 81 47 77m25-14L61 52m26-3-5-14" vectorEffect="non-scaling-stroke" />
        <path d="M138 37c4-12 17-19 23-13 5 6-7 15-9 7-2-6 11-15 24-15" vectorEffect="non-scaling-stroke" />
        <rect x="174" y="24" width="191" height="107" rx="9" fill={paper} vectorEffect="non-scaling-stroke" />
        <circle cx="269" cy="28.5" r="1.6" fill="currentColor" stroke="none" />
        <rect x="182" y="33" width="84" height="77" rx="5" fill={glow} vectorEffect="non-scaling-stroke" />
        <rect x="272" y="33" width="85" height="77" rx="5" fill="#fffa72" vectorEffect="non-scaling-stroke" />
        <g strokeWidth="var(--team-sync-portrait, .98px)" stroke="#22251f" fill="#fffdf5">
          <path d="M203 95c-21-21-11-45 3-43 5-17 31-17 39 0 9 19 8 39-4 45Z" fill="#272b24" vectorEffect="non-scaling-stroke" />
          <path d="M187 110q2-18 25-22l20 1q22 2 27 21Z" vectorEffect="non-scaling-stroke" />
          <path d="M216 80v9q-9 5 4 10 9 1 12-6l-4-5v-8Z" vectorEffect="non-scaling-stroke" />
          <path d="M212 60q12 2 20-10c0 7 7 10 9 10l1 12c1 12-15 18-24 9l-6-7c-9 1-10-12-2-10l2 2Z" vectorEffect="non-scaling-stroke" />
          <path d="m211 70-2-2m24-2 2 5-3 1m-8 2q4 5 9 2" fill="none" vectorEffect="non-scaling-stroke" />
          <g fill="#22251f" stroke="none">
            <ellipse cx="225" cy="66" rx="1.5" ry="2" vectorEffect="non-scaling-stroke" />
            <ellipse cx="237" cy="65" rx="1.35" ry="1.9" vectorEffect="non-scaling-stroke" />
          </g>
          <ellipse cx="220" cy="72" rx="3.5" ry="2" fill="#ffadbd" stroke="none" />
          <path d="m201 104-1 6m44 0-2-7" vectorEffect="non-scaling-stroke" />
          <path d="M282 110q3-20 26-22h15q21 3 25 22Z" fill="#ffc3e8" vectorEffect="non-scaling-stroke" />
          <path d="M308 80v9c-6 2-1 9 6 9q10-1 10-7l-4-3V76Z" vectorEffect="non-scaling-stroke" />
          <path d="M295 55q-7 28 8 30 13 2 18-10c9 2 12-12 3-11l-2 1V54Z" vectorEffect="non-scaling-stroke" />
          <path d="M294 59q-12-8 1-13 2-9 13-4 14-9 18 4 13 3 3 19-5-4-8 3l-4 1q0-8-3-14c-4 9-13 4-12 1q-5 4-8 3Z" fill="#272b24" vectorEffect="non-scaling-stroke" />
          <path d="m303 67-2 5 3 1m-2 4q6 2 9-3m10-4 3-2m-29 35 2 7m35 0 1-6" fill="none" vectorEffect="non-scaling-stroke" />
          <g fill="none">
            <circle cx="296" cy="67" r="5.4" vectorEffect="non-scaling-stroke" />
            <circle cx="310" cy="67" r="5.4" vectorEffect="non-scaling-stroke" />
            <path d="M302 67h3m10 0 5-1" vectorEffect="non-scaling-stroke" />
          </g>
          <g fill="#22251f" stroke="none">
            <circle cx="297" cy="67" r="1.2" vectorEffect="non-scaling-stroke" />
            <circle cx="309" cy="67" r="1.2" vectorEffect="non-scaling-stroke" />
          </g>
        </g>
        <path d="M158 129h223l-4 5q-3 3-8 3H170q-6 0-9-4Z" fill={paper} vectorEffect="non-scaling-stroke" />
        <rect x="258" y="115" width="22" height="9" rx="4.5" fill="#ffc3e8" vectorEffect="non-scaling-stroke" />
        <path d="M264 120q5-4 10 0" stroke="#22251f" vectorEffect="non-scaling-stroke" />
        <circle cx="246" cy="119.5" r="3.1" vectorEffect="non-scaling-stroke" />
        <circle cx="292" cy="119.5" r="3.1" vectorEffect="non-scaling-stroke" />
        <path d="M343 11h36a12 12 0 0 1 12 12v13q0 11-12 11h-25l-13 10 2-10q-12 0-12-12V23q0-12 12-12Z" fill="#ffc3e8" vectorEffect="non-scaling-stroke" />
        <g stroke="#26261d" fill="#fffef7">
          <rect x="347" y="22" width="20" height="14" rx="3" vectorEffect="non-scaling-stroke" />
          <path d="m367 27 8-5v14l-8-5Z" vectorEffect="non-scaling-stroke" />
        </g>
        <path d="M414 92c0-10-20-9-11-19 5-5 18-2 18-15m3 36c-1-9 12-7 13-15" vectorEffect="non-scaling-stroke" />
        <path d="M438 106c37-7 27 27-3 20" vectorEffect="non-scaling-stroke" />
        <path d="M393 101h53q-1 36-26 36c-17 0-26-12-27-36Z" fill={glow} vectorEffect="non-scaling-stroke" />
        <path d="M388 137h66" vectorEffect="non-scaling-stroke" />
      </g>
    </svg>
  );
}
