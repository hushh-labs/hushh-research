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

// Morning bell
export const ScheduleBannerIllustration = memo(function ScheduleBannerIllustration() {
  const id = useId();
  return (
    <BannerDrawing id={id}>
      <path d="M9 184h341" />
      <path d="M23 184a77 77 0 0 1 154 0" fill={`url(#${id})`} />
      <path d="m26 121-10-4m27-12L31 93m36 2-5-14m32 8V69" />
      <path d="M26 51c10-20 32-17 31-1 9-18 24-24 38-20" />
      <g transform="rotate(-10 183 110)">
        <path d="M126 55 154 78m73-25-15 12M177 47V31h14v16" fill="var(--banner-paper)" />
        <rect x="171" y="27" width="26" height="7" rx="3.5" fill="#fffa72" />
        <path d="M121 32c-1-8 12-8 12-2l-4 7Z" fill="var(--banner-paper)" />
        <path d="M105 72c-11-18 6-46 32-43 11 1 20 7 23 14Z" fill="#ffc3e8" />
        <path d="M108 64c-4-11 3-22 11-25" />
        <path d="M210 43c12-22 45-19 55 4 4 9 3 18-1 25Z" fill="#fffa72" />
        <path d="M234 36c9 0 18 6 20 14" />
        <path d="m144 151-12 20q0 8 9 5l20-17m47 2 15 29c4 6 11 2 10-4l-9-38" fill="var(--banner-paper)" />
        <circle cx="184" cy="109" r="65" fill="var(--banner-paper)" />
        <circle cx="184" cy="109" r="56.5" fill="var(--banner-paper)" />
        <path d="M184 58v8m51 43h-8m-43 51v-8m-51-43h8" />
        <path d="m155 89 29 20 30-30" />
        <circle cx="184" cy="109" r="5.4" fill="#ffda0b" />
      </g>
      <path d="M83 184c-6-25-17-36-39-41 3 26 14 37 39 41Z" fill="var(--banner-paper)" />
      <path d="M82 184c0-20 4-42 21-52 2 16-1 38-21 52Z" fill="#fffa72" />
      <path d="m83 184-22-25" />
      <path d="M290 184q0-37 16-77m-15 60c0-27-8-43-31-50 0 25 11 39 31 50Z" fill="var(--banner-paper)" />
      <path d="M290 184q10-44 51-39c-10 24-23 35-51 39Z" fill="#ffc3e8" />
      <path d="m291 182 30-25M282 49l11-10m-4 25 17-6" />
      <g transform="translate(306 101) rotate(12)">
        <path d="M-8-9c-22-25 20-33 14-3C23-35 39-5 12-3 42 3 22 30 9 10c9 31-28 23-15 0-25 21-33-15-8-13-24-14-1-32 6-6Z" fill="var(--banner-paper)" />
        <circle r="8.7" fill="#ffda0b" />
      </g>
    </BannerDrawing>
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

export const InsightsBannerIllustration = memo(function InsightsBannerIllustration() {
  const id = useId();
  return (
    <BannerDrawing id={id}>
        <svg viewBox="0 0 300 144" width="360" height="200" stroke="none" fill="black" focusable="false">
          <defs>
            <linearGradient id={`${id}-sky`} x1=".2" x2=".45" y2=".96">
              <stop stopColor="#46568f" />
              <stop offset=".37" stopColor="#9789c9" />
              <stop offset=".71" stopColor="#ffbdab" />
              <stop offset="1" stopColor="#ffe2b7" />
            </linearGradient>
            <linearGradient id={`${id}-sea`} x2="0" y2="1">
              <stop stopColor="#d0aacc" />
              <stop offset="1" stopColor="#778aca" />
            </linearGradient>
            <linearGradient id={`${id}-dome`} x1="0" y1="0" x2="1" y2=".26">
              <stop stopColor="#4b69a2" />
              <stop offset=".46" stopColor="#69a1c1" />
              <stop offset="1" stopColor="#bee8d6" />
            </linearGradient>
            <path id={`${id}-star`} fill="#fff1ac" d="M0 -6Q.45 -.8 4.6 0 1 .5 0 6 -.8 1 -4.6 0Q-.6 -.6 0 -6Z" />
            <g id={`${id}-pine`} fill="currentColor">
              <path d="M-1 -9h2V0h-2zm1 -41 -6 17 3 -1 -6 13 5 -2 -9 15 13 -3 12 3 -8 -14 5 1 -6 -13 3 2z" />
              <path d="M0 -49v38l11 3 -7 -14 5 1 -6 -13 3 2Z" fill="#182951" opacity=".35" />
            </g>
          </defs>
          <path fill={`url(#${id}-sky)`} d="M0 0h300v144H0z" />
          <circle cx="47" cy="31" r="24" fill="#fffbea" opacity=".07" />
          <circle cx="47" cy="31" r="19" fill="#fffbea" opacity=".07" />
          <path d="M50 16a16 16 0 1 0 11 24Q38 42 50 16Z" fill="#fff3c7" />
          <g fill="#f4f3fe">
            <circle cx="22" cy="12" r=".9" />
            <circle cx="15" cy="40" r=".8" />
            <circle cx="75" cy="28" r="1.3" />
            <circle cx="105" cy="10" r="1.05" />
            <circle cx="125" cy="20" r="1" />
            <circle cx="63" cy="8" r=".9" />
            <circle cx="154" cy="13" r="1" />
            <circle cx="193" cy="42" r=".9" />
            <circle cx="135" cy="48" r=".85" />
            <circle cx="83" cy="18" r=".74" />
            <circle cx="58" cy="55" r=".97" />
            <circle cx="171" cy="50" r=".72" />
            <circle cx="160" cy="62" r="1" />
            <circle cx="147" cy="52" r=".9" />
          </g>
          <use href={`#${id}-star`} transform="translate(19 24) scale(.8)" />
          <use href={`#${id}-star`} transform="translate(85 41) scale(.6)" />
          <use href={`#${id}-star`} transform="translate(73 13) scale(.55)" />
          <use href={`#${id}-star`} transform="translate(199 13) scale(.55)" />
          <path d="M134 36l19 -13 21 8 20 -13 27 6" stroke="#f7e1cf" fill="none" strokeWidth="1" opacity=".85" />
          <g fill="#fff5cf">
            <circle cx="134" cy="36" r="2.1" />
            <circle cx="153" cy="23" r="2.8" />
            <circle cx="174" cy="31" r="2.2" />
            <circle cx="194" cy="18" r="2.8" />
            <circle cx="221" cy="24" r="2.1" />
          </g>
          <use href={`#${id}-star`} transform="translate(153 23) scale(1.4)" />
          <use href={`#${id}-star`} transform="translate(194 18) scale(1.2)" />
          <g fill="#f8c6d3" opacity=".7">
            <path d="M-8 57q18 -2 27 0 14 -6 25 2l24 3H0ZM136 74q22 -1 31 -6 10 -4 26 0l28 -1 36 9h-79Z" />
            <path d="M78 59l41 -2 35 3Z" />
          </g>
          <path d="M0 71l22 10 24 -6 21 6 39 -13 25 9 37 10 29 -9 23 5 80 -23v49H0" fill="#aa80a2" />
          <path d="M0 75l40 12 26 -8 38 -5 20 11 27 8 21 -1 30 -6 24 3 23 -11 51 6v21H0Z" fill="#71699d" />
          <path d="M0 98h300v46H0z" fill={`url(#${id}-sea)`} />
          <path d="M0 80q28 -4 68 12l65 -6 45 14 -49 9 -15 5 -19 -3H0" fill="#424b80" />
          <g fill="none" strokeLinecap="round" strokeWidth="1.5">
            <path d="M146 103h32m9 2h34m-69 2h12m10 3h17m-27 4h14m-43 7h36m13 -2h23" stroke="#f9bfaf" />
            <path d="M160 105h19m-30 5h14m33 1h12m-37 8h11m-35 5h23" stroke="#f9dcab" />
          </g>
          <path d="M0 103l28 -9 57 -3 30 12 25 9 12 15 44 17H0" fill="#373e70" />
          <g color="#29386c">
            <use href={`#${id}-pine`} transform="translate(26 108) scale(.92)" />
            <use href={`#${id}-pine`} transform="translate(44 108) scale(.64)" />
            <use href={`#${id}-pine`} transform="translate(138 117) scale(.7)" />
            <use href={`#${id}-pine`} transform="translate(150 126) scale(.52)" />
          </g>
          <g stroke="#212e51" strokeWidth="1.65" strokeLinejoin="round" strokeLinecap="round">
            <path d="M50 108V78h69v30" fill="#fff1d8" />
            <path d="M50 78h37v26H50Z" stroke="none" fill="#b5b6ce" />
            <path d="M47 79a37 35 0 0 1 74 0Z" fill={`url(#${id}-dome)`} />
            <path d="M80 45Q62 52 61 77M95 46q-12 3 -13 31" stroke="#45619a" strokeWidth="1.3" fill="none" />
            <path d="M93 45q11 5 16 31H96q0 -16 -10 -32Z" fill="#2e4370" />
            <g transform="translate(96 61) rotate(-33)">
              <path d="M-3 -5h16V6H-3Z" fill="#ed805c" />
              <path d="M10 -8h27V8H10z" fill="#ffcb71" />
              <path d="M11 -4h24M10 -8V8" stroke="#fff5c3" strokeWidth="2" />
              <path d="M34 -10h6v20h-6z" fill="#367da4" />
            </g>
            <path d="M45 77h78v6H45z" fill="#5772a3" />
            <path d="M43 106h83v5H43z" fill="#494b79" />
            <path d="M53 83h64" stroke="#283456" strokeWidth="2.2" />
            <g fill="#ffd677">
              <path d="M59 96v-6h5v6zm11 0v-6h5v6zm35 0v-6h5v6z" />
              <path d="M85 106V94a6 6 0 1 1 12 0v12Z" />
            </g>
            <path d="M91 93v11m-5 -8h10" strokeWidth="1.2" />
          </g>
          <path d="M0 107l42 -6 26 4 34 4 22 6q8 6 20 6t35 7q31 1 47 16H0" fill="#41477d" />
          <path d="M89 109q-21 8 2 10 50 3 47 25h-26q6 -11 -22 -18t-6 -17Z" fill="#d4979c" />
          <path d="M0 122q39 -17 69 0l49 22H0m117 0 29 -14q22 -8 43 3l17 11Z" fill="#23345c" />
          <g color="#1e3254">
            <use href={`#${id}-pine`} transform="translate(11 134) scale(1.68)" />
            <use href={`#${id}-pine`} transform="translate(33 143) scale(1.11)" />
            <use href={`#${id}-pine`} transform="translate(55 145) scale(.55)" />
            <use href={`#${id}-pine`} transform="translate(168 152) scale(.72)" />
          </g>
          <g fill="#ffd481">
            <circle cx="37" cy="97" r="1.8" />
            <circle cx="60" cy="119" r="1.7" />
            <circle cx="127" cy="99" r="1.2" />
            <circle cx="46" cy="116" r="1.5" />
            <circle cx="134" cy="130" r="1.7" />
            <circle cx="106" cy="137" r="1.4" />
            <circle cx="127" cy="116" r="1.4" />
            <circle cx="72" cy="132" r="1.3" />
          </g>
        </svg>
    </BannerDrawing>
  );
});
