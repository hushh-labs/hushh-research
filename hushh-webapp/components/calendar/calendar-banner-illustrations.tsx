import { memo, useId, type ReactNode } from "react";
import styles from "./calendar-hero-banner.module.css";

// Inline on the first render. Each retained tab owns its gradient.
function BannerDrawing({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div className={styles.art} aria-hidden="true">
      <svg viewBox="0 0 360 200" width="360" height="200" focusable="false">
        <defs>
          <linearGradient id={id} x1="5%" y1="64%" x2="98%" y2="38%">
            <stop stopColor="#ffda0b" />
            <stop offset=".33" stopColor="#ffdf39" />
            <stop offset=".78" stopColor="#ffc4d1" />
            <stop offset="1" stopColor="#ffc4ec" />
          </linearGradient>
        </defs>
        <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
          {children}
        </g>
      </svg>
    </div>
  );
}

// Pencil in. The selected calendar date is already local to the active time zone.
export const ScheduleBannerIllustration = memo(function ScheduleBannerIllustration({ date }: { date: string }) {
  const sun = useId();
  const top = useId();
  return (
    <div className={styles.art} aria-hidden="true">
      <svg data-calendar-art="pencil-in" focusable="false" viewBox="0 0 250 148" aria-hidden="true">
      <defs>
       <linearGradient id={sun} x1="0" y1=".25" x2=".8" y2=".7"><stop stopColor="#ffda04"/><stop offset=".52" stopColor="#ffe978"/><stop offset="1" stopColor="#ffb2d9"/></linearGradient>
       <linearGradient id={top}><stop stopColor="#ffb2d9"/><stop offset=".48" stopColor="#ffd4dc"/><stop offset="1" stopColor="#ffed8a"/></linearGradient>
      </defs>
      <g fill="none" stroke="#232728" strokeWidth="1.85" strokeLinejoin="round" strokeLinecap="round">
       <path d="M10 132h228M22 58l-9-5m19-5-7-11m22 5-2-10" stroke="currentColor"/>
       <path d="M25 132A42 42 0 0 1 82 71L98 132Z" fill={`url(#${sun})`}/>
       <path d="M179 26q7 0 9 9l19 89q2 8-5 8h-56Z" fill="#ffafd4"/>
       <path d="m179 26-14 102h27l-4-93q0-8-9-9Z" fill="#292433"/>
       <g transform="translate(72 22) skewX(-12)">
        <rect x="10" y="4" width="119" height="106" rx="9" fill="#ff9cc9"/>
        <rect x="5" y="2" width="119" height="108" rx="9" fill="#fff"/>
        <rect width="119" height="110" rx="9" fill="#fffefa"/>
        <path d="M0 26V9Q0 0 9 0H110Q119 0 119 9V26Z" fill={`url(#${top})`}/>
        <g fill="#242728" stroke="none"><circle cx="20" cy="13" r="5.5"/><circle cx="59" cy="13" r="5.5"/><circle cx="98" cy="13" r="5.5"/></g>
        <g fill="#fffef8"><rect x="16.5" y="-11" width="7" height="26" rx="3.5"/><rect x="55.5" y="-11" width="7" height="26" rx="3.5"/><rect x="94.5" y="-11" width="7" height="26" rx="3.5"/></g>
        <text data-art-day="" x="36" y="80" fontSize="47" fontWeight="800" letterSpacing="-2" stroke="none" textAnchor="middle" fill="#16232c">{Number(date.slice(-2))}</text>
        <path d="M13 90q14-5 42-2" stroke="#ffda14" strokeWidth="5"/>
        <rect x="69" y="40" width="38" height="14" rx="4.5" fill="#ffe03d"/><rect x="69" y="64" width="28" height="14" rx="4.5" fill="#ffbfdf"/>
        <path d="M67 94q7-7 9-3t10 0q4-2 5 3t12-3" strokeWidth="1.6"/>
       </g>
       <g transform="translate(155 113) rotate(-51)">
        <path d="M0 0 20-8h87q6 0 6 6v4q0 6-6 6H20Z" fill="#fff9e0"/>
        <path d="M9-3.6v7.2L0 0Z" fill="#232728"/>
        <path d="M20-8h69V8H20q5-8 0-16Z" fill="#ffda10"/>
        <path d="M24-3h65" stroke="#fff1a5" strokeWidth="3"/>
        <path d="M89-8h8V8h-8Z" fill="#fff"/>
        <path d="M97-8h11q5 0 5 5v6q0 5-5 5H97Z" fill="#ffb6d1"/>
       </g>
      </g></svg>
    </div>
  );
});

// Special delivery
export const InvitationsBannerIllustration = memo(function InvitationsBannerIllustration() {
  const id = useId();
  return (
    <BannerDrawing id={id}>
      <path d="M8 159c44-2 42-32 24-28-22 5 21 53 67 5" />
      <path d="M22 179c27 8 56-1 70-24M73 64l-18-7m26-12L69 30m27 6-2-12" />
      <path d="M120 122C144 45 96 49 117 26c27-24 98 13 101 75" fill="#ffc3e8" />
      <path d="M115 126 53 101l11 21-9 8 17 10-6 14 47-5Z" fill="#ffda0b" />
      <path d="m69 130 29 4m-26 6 29-1" />
      <path d="M242 68l25 5-24 10Z" fill="#fffa72" />
      <path d="M87 133c28-4 66-42 91-65 38-35 71-23 72 5 0 25-27 33-49 55-31 32-72 43-114 5Z" fill="var(--banner-paper)" />
      <circle cx="232" cy="66" r="3.4" fill="currentColor" stroke="none" />
      <ellipse cx="225" cy="80" rx="8.5" ry="4.1" fill="#ffc3e8" stroke="none" />
      <path d="M140 126C116 119 93 121 87 103c-2-7 4-11 12-11C75 81 78 63 92 66 63 45 83 37 100 43 137 55 185 68 188 97c2 18-23 35-48 29Z" fill={`url(#${id})`} />
      <path d="m92 66 30 11m-23 15 21 3" />
      <path d="M258 77q14-1 22 32" />
      <g transform="rotate(13 275 139)">
        <rect x="219" y="108" width="110" height="68" rx="6" fill="var(--banner-paper)" />
        <path d="m220 172 54-38 54 38-4 4H224Z" fill="#ffc3e8" />
        <path d="M220 111q1-3 6-3h96q5 0 6 3l-47 35q-7 5-14 0Z" fill="var(--banner-paper)" />
        <circle cx="274" cy="145" r="7" fill="#ffda0b" />
      </g>
      <path d="M270 48c12-25 35-31 40-23 5 10-9 16-15 9" />
      <path d="m314 77 14-7m-8 21 23 2" />
      <path d="M126 181h67m-36-10h50" />
    </BannerDrawing>
  );
});

// Bright idea
export const InsightsBannerIllustration = memo(function InsightsBannerIllustration() {
  const id = useId();
  return (
    <BannerDrawing id={id}>
      <path d="M8 185h344" />
      <path d="M19 185q0-48 50-59l11 59Z" fill="#fffa72" />
      <path d="M247 185c1-45 34-64 68-63 26 1 28 25 28 45q0 18-16 18Z" fill="#ffc3e8" />
      <path d="M34 185 58 68l142-7 42 124Z" fill="#ffc3e8" />
      <path d="M41 185 73 53q1-7 11-7h108l29 29-23 101q-2 9-11 9Z" fill="var(--banner-paper)" />
      <path d="m192 46-4 29h33Z" fill="#fffa72" />
      <path d="M88 73h67m-73 13h41" />
      <path d="M68 159q15-1 31-27c19-31 20 23 46-5q20-18 48-32" />
      <circle cx="100" cy="131" r="5" fill="#ffda0b" />
      <path d="m71 171 73-1" />
      <path d="M217 141c-4-21-38-31-38-70 0-78 119-79 119-1 0 35-27 43-37 71Z" fill={`url(#${id})`} />
      <path d="M185.2 97C204 87 206 67 222 78S240 98 252 81l14-23M227 140Q225 103 214 74.7M246 140Q246 107 252 81" />
      <circle cx="266" cy="58" r="6" fill="var(--banner-paper)" />
      <path d="M207 144q0-5 7-5h50q6 0 6 5v4q0 4-6 4h-50q-7 0-7-5Zm5 14q0-6 6-6h43q5 0 5 6t-5 6h-43q-6 0-6-6Zm8 12q0-6 6-6h27q6 0 6 6t-6 6h-27q-6 0-6-6Z" fill="var(--banner-paper)" />
      <path d="M225 176c6 12 23 12 28 0Z" fill="#fffa72" />
      <path d="m311 45 19-13m-16 34 26-2m-31 23 14 7M162 35l-16-12m34 4-4-15" />
      <circle cx="37" cy="49" r="13" fill="#ffda0b" stroke="none" />
      <path d="M37 36q12 1 13 13" />
    </BannerDrawing>
  );
});
