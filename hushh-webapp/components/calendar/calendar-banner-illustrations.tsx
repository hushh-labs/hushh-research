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

export type InvitationBadge = "clock" | "overlap" | "check";

// Your invitation
export const InvitationsBannerIllustration = memo(function InvitationsBannerIllustration({ badge }: { badge: InvitationBadge }) {
  const id = useId();
  return (
    <div className={styles.art} aria-hidden="true">
      <svg data-calendar-art="your-invitation" focusable="false" viewBox="0 0 250 148">
        <defs>
          <linearGradient id={`${id}-tab`} x2="1" y2=".08">
            <stop stopColor="#ffb2d9"/>
            <stop offset=".48" stopColor="#ffd4dc"/>
            <stop offset="1" stopColor="#ffed8a"/>
          </linearGradient>
          <linearGradient id={`${id}-fold`} x1=".1" y1=".4" x2=".92" y2=".6">
            <stop stopColor="#fff0d4"/>
            <stop offset=".56" stopColor="#ffcfdb"/>
            <stop offset="1" stopColor="#ffabd3"/>
          </linearGradient>
          <linearGradient id={`${id}-gold`} x1=".17" y1=".09" x2=".86" y2=".91">
            <stop stopColor="#ffda04"/>
            <stop offset=".55" stopColor="#ffea73"/>
            <stop offset="1" stopColor="#ffb38c"/>
          </linearGradient>
        </defs>
        <g fill="none" stroke="#232728" strokeWidth="1.85" strokeLinejoin="round" strokeLinecap="round">
          <path d="M10 132h228M25 54l-10-4m19-6-8-10m21 5-2-12" stroke="currentColor"/>
          <path d="M34 64 108 21q6-4 13 0l74 43v59q0 9-9 9H43q-9 0-9-9Z" fill="#ff97bc"/>
          <path d="m34 64 80 51 81-51" fill="#dc7997" stroke="none"/>
          <g transform="rotate(-7 111 68)">
            <rect x="57" y="26" width="118" height="88" rx="9" fill="#ffca76"/>
            <rect x="53" y="23" width="118" height="88" rx="9" fill="#fffefa"/>
            <path d="M53 44V32q0-9 9-9h100q9 0 9 9v12Z" fill={`url(#${id}-tab)`}/>
            <g fill="#232728" stroke="none">
              <circle cx="73" cy="33" r="5"/>
              <circle cx="112" cy="33" r="5"/>
              <circle cx="151" cy="33" r="5"/>
            </g>
            <g fill="#fffefa">
              <rect x="69.5" y="12" width="7" height="23" rx="3.5"/>
              <rect x="108.5" y="12" width="7" height="23" rx="3.5"/>
              <rect x="147.5" y="12" width="7" height="23" rx="3.5"/>
            </g>
            <circle cx="126" cy="61" r="8.2" fill="#ffb2d9"/>
            <path d="M111 83c0-18 29-18 30 0Z" fill="#ffb2d9"/>
            <circle cx="102" cy="59" r="9.3" fill="#ffdf41"/>
            <path d="M85 83c1-19 33-19 34 0Z" fill="#ffdf41"/>
          </g>
          <path d="M34 64l80 48 81-48v59q0 9-9 9H43q-9 0-9-9Z" fill="#ffb4d6"/>
          <path d="m40 74 52 31-52 22Z" fill="#fff2df" opacity=".38" stroke="none"/>
          <path d="m40 129 65-36q9-5 18 0l67 36" stroke="#df819e" strokeWidth="5"/>
          <path d="m35 127 70-31q9-4 18 0l70 31q-2 5-8 5H44q-7 0-9-5Z" fill={`url(#${id}-fold)`}/>
          <path d="m62 120 38-17" stroke="#fff8eb" strokeWidth="2.5"/>
          {badge === "check" ? (
            <g transform="translate(191 100)" data-invitation-art="check">
              <circle cx="3" cy="1" r="30" fill="#6cad95" />
              <circle r="30" fill="#93e3c3" />
              <circle r="23" fill="#fffef9" />
              <path d="M-11 0l8 8L12-9" strokeWidth="5" stroke="#236958" />
            </g>
          ) : (
            <g data-invitation-art={badge} transform="translate(191 100) rotate(13)">
              <circle cx="3" cy="1" r="30" fill="#ef997d"/>
              <circle r="30" fill={`url(#${id}-gold)`}/>
              <circle r="23" fill="#fffef9"/>
              <path d="M0-19v2m19 17h-2M0 19v-2m-19-17h2"/>
              <path d="m-11-4 11 4 6-13" strokeWidth="2.6"/>
              <circle r="2.8" fill="#ffda04"/>
            </g>
          )}
          {badge === "overlap" && (
            <g transform="translate(218 82)">
              <circle r="13" fill="#ff966d" />
              <path d="M0-6v7m0 5v.1" strokeWidth="3.4" />
            </g>
          )}
          <path d="m208 61 7-11m4 20 11-5" stroke="currentColor"/>
        </g>
      </svg>
    </div>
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
