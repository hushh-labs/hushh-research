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

export const InvitationsBannerIllustration = memo(function InvitationsBannerIllustration() {
  const id = useId();
  return (
    <BannerDrawing id={id}>
        <svg viewBox="0 0 300 144" width="360" height="200" stroke="none" fill="black" focusable="false">
          <defs>
            <linearGradient id={`${id}-sky`} x2="0" y2="1">
              <stop stopColor="#ffd1b9" />
              <stop offset=".6" stopColor="#fff0ca" />
              <stop offset="1" stopColor="#fff7e8" />
            </linearGradient>
            <linearGradient id={`${id}-box`} x1="0" x2="0" y1="0" y2="1">
              <stop stopColor="#ffa078" />
              <stop offset=".4" stopColor="#f97b5e" />
              <stop offset="1" stopColor="#e65149" />
            </linearGradient>
            <g id={`${id}-shrub`} fill="none" stroke="#2c765e" strokeLinecap="round">
              <path d="M0 4Q4 -22 -5 -39" strokeWidth="2.5" />
              <path d="M-1 -15q-9 -3 -11 -9m13 19q9 -8 10 -11M0 -23l6 -11" strokeWidth="6" />
            </g>
            <g id={`${id}-daisy`}>
              <g fill="#fff8e7">
                <ellipse cy="-3" rx="1.65" ry="3" />
                <ellipse cy="3" rx="1.65" ry="3" />
                <ellipse cx="-3" rx="3" ry="1.65" />
                <ellipse cx="3" rx="3" ry="1.65" />
              </g>
              <circle r="1.85" fill="#ffbd46" />
            </g>
            <g id={`${id}-house`}>
              <path d="M-1 -14L8 -23 16 -14V0H0" fill="#fff7df" />
              <path d="M8 -23H28l10 9H16" fill="#b56b56" />
              <path d="M16 -14H36V0H16" fill="#f6b686" />
              <path d="M4 0v-9h5v9m11 -5v-5h4v5m4 0v-5h4v5" fill="#715977" />
            </g>
          </defs>
          <path d="M0 0h300v144H0z" fill={`url(#${id}-sky)`} />
          <circle cx="183" cy="53" r="27" fill="#fff4d4" />
          <path d="M0 34q19 -1 22 -7t20 -6q7 -12 20 -4 9 -1 13 9l24 5zm110 10 22 -4q8 -11 23 -1l19 5zm71 -16q11 -4 16 -3 9 -9 21 -6t17 5l25 4z" fill="#fff9eb" opacity=".85" />
          <path d="M0 63q33 -27 68 -1t66 2q17 -10 35 -5t38 -5q30 -17 55 -4l38 12v46H0" fill="#e9a998" />
          <path d="M0 72q29 -15 63 0t62 -3q7 -4 32 9 23 7 39 -5 28 -16 50 -6l54 12v21H0" fill="#b68a96" />
          <path d="M0 84h300v60H0z" fill="#91c7cb" />
          <path d="M114 87h112m-46 6h51m-56 5h36m-10 6h39m-41 8h17m-31 6h16" stroke="#ffedcd" fill="none" strokeWidth="2" strokeLinecap="round" />
          <path d="M0 69Q42 48 65 72L96 85Q111 79 125 81T152 89L184 94 128 100Z" fill="#598e83" />
          <use href={`#${id}-house`} transform="translate(129 93) scale(.85)" />
          <use href={`#${id}-house`} transform="translate(152 93) scale(.54)" />
          <path d="M0 73q29 -11 55 17l45 10q53 -17 79 -2l13 2 -16 3 -17 7 37 5 65 29H0" fill="#99c18a" />
          <path d="M0 86q31 -13 76 14l49 9q31 -9 58 5l19 7q19 -2 48 23H0" fill="#4f9778" />
          <path d="M0 104q14 -27 44 -7 15 5 22 20l28 7 15 -14q34 -15 52 7 19 1 24 14l35 13H0" fill="#2f7465" />
          <g stroke="#3b3f52" strokeWidth="1.5" strokeLinejoin="round">
            <path d="M75 84h13v53H75z" fill="#f1ab66" />
            <path d="M84 89h4v43h-4z" fill="#905446" stroke="none" />
            <path d="M48 90h72v7H48z" fill="#ffd48d" />
            <path d="M62 97l12 16v-10l-5 -6Z" fill="#dd8b61" />
            <path d="M45 90V61c0 -11 7 -20 20 -20h41q19 0 19 21v28Z" fill={`url(#${id}-box)`} />
            <path d="M51 56q2 -10 15 -10h29" fill="none" stroke="#ffb692" strokeWidth="3.5" strokeLinecap="round" />
            <path d="M88 90V61a18.5 19 0 0 1 37 0v29Z" fill="#bb4745" />
            <path d="M92 86V62a14.5 15 0 0 1 29 0v24z" fill="#593848" />
            <path d="M88 90l20 11h30l-13 -11Z" fill="#fa926a" />
            <path d="M88 90v4l20 11h30v-4h-30Z" fill="#ca5145" />
            <path d="M65 68V24h24l-6 6 6 7H70v31Z" fill="#147392" />
            <circle cx="67" cy="68" r="5" fill="#ffe8a4" />
          </g>
          <g transform="translate(93 65) rotate(-10)" stroke="#41475b" strokeLinejoin="round" strokeWidth="1.25">
            <rect width="42" height="27" rx="2" fill="#fff5d7" />
            <path d="M1 26L18 11h6l17 15" fill="#fffef4" />
            <path d="M0 1l21 16L42 1Z" fill="#fffdf3" />
            <circle cx="21" cy="15" r="5.6" fill="#ed654c" stroke="none" />
            <path d="M18.5 15l2 1.8 3.5 -4" fill="none" stroke="#fffdf5" strokeWidth="1.5" strokeLinecap="round" />
          </g>
          <g stroke="#273b50" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round">
            <path d="M112 41l-2 -8m10 3 -2 7" strokeWidth="1.5" />
            <path d="M96 21l-13 -8q6 12 17 17" fill="#175f95" />
            <path d="M91 20Q102 25 111 22q5 -14 17 -8 8 4 4 13 -6 16 -23 9Z" fill="#408bca" />
            <path d="M112 34q16 -3 15 -10l5 -1q-1 12 -15 13Z" fill="#fff5db" stroke="none" />
            <path d="M130 19l8 4 -7 1Z" fill="#edaa38" />
            <circle cx="125.5" cy="18.5" r="1.7" fill="#243a4b" stroke="none" />
            <path d="M117 25q-10 10 -25 0 11 -6 20 -4" fill="#1d648e" />
          </g>
          <path d="M137 21Q156 9 169 22C178 32 167 37 162 30Q155 21 186 16Q202 13 209 17" stroke="#ab716a" strokeWidth="1.2" strokeLinecap="round" strokeDasharray="3 4" fill="none" />
          <g transform="translate(208 18) rotate(15) scale(.72)" stroke="#705972" strokeWidth="1.8" strokeLinejoin="round">
            <path d="M0 0L31 -11 20 12 12 6 8 9 7 3Z" fill="#fffbeb" />
            <path d="M8 9l3 -5 20 -15L7 3Z" fill="#efa28d" />
          </g>
          <use href={`#${id}-shrub`} transform="translate(12 138) scale(1.5) rotate(13)" />
          <use href={`#${id}-shrub`} transform="translate(49 144) rotate(-27)" />
          <use href={`#${id}-shrub`} transform="translate(101 144) rotate(23)" />
          <path d="M-10 133Q15 104 51 128t45 4q29 -11 62 4l23 8H0" fill="#155860" />
          <g fill="#a0be69">
            <ellipse cx="25" cy="118" rx="5" ry="12" transform="rotate(-25 25 118)" />
            <ellipse cx="57" cy="126" rx="5" ry="13" transform="rotate(-39 57 126)" />
            <ellipse cx="99" cy="132" rx="6" ry="14" transform="rotate(28 99 132)" />
            <ellipse cx="132" cy="118" rx="5" ry="11" transform="rotate(38 132 118)" />
          </g>
          <use href={`#${id}-daisy`} transform="translate(15 125) scale(1.3)" />
          <use href={`#${id}-daisy`} transform="translate(36 115) rotate(35)" />
          <use href={`#${id}-daisy`} transform="translate(53 136) rotate(-15) scale(1.4)" />
          <use href={`#${id}-daisy`} transform="translate(118 126) rotate(15) scale(1.25)" />
          <use href={`#${id}-daisy`} transform="translate(147 118) rotate(23)" />
          <use href={`#${id}-daisy`} transform="translate(169 134) rotate(14) scale(.65)" />
        </svg>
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
