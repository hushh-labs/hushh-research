export default function KeyBackPhone() {
  return (
    <>
      <defs>
        <radialGradient id="kpbackW" gradientUnits="userSpaceOnUse" cx="230" cy="-225.5" r="560">
          <stop offset="0.96964" stopColor="#b8894d" />
          <stop offset="1.00000" stopColor="#9a6f33" />
        </radialGradient>
      </defs>
      <path
        d="M60.9 236L72.1 242L84 245.8L96.1 249.3L108.2 252.5L120.4 255.4L133 256.1L140.5 267.1L132.6 319.1L111.6 316.3L98.2 313.1L84.9 309.6L71.6 305.7L58.5 301.5L38 297L53.4 247Z"
        fill="#3f2610"
        fillOpacity="0.3"
        stroke="#3f2610"
        strokeOpacity="0.3"
        strokeWidth="12"
        strokeLinejoin="round"
        style={{ filter: 'blur(4.5px)' }}
      />
      <path
        d="M60.9 236L72.1 242L84 245.8L96.1 249.3L108.2 252.5L120.4 255.4L133 256.1L137.5 263.2L129.6 312.1L111.6 309.3L98.2 306.1L84.9 302.6L71.6 298.7L58.5 294.5L41 290L56.4 243.2Z"
        fill="url(#kpbackW)"
        stroke="url(#kpbackW)"
        strokeWidth="8.8"
        strokeLinejoin="round"
      />
    </>
  );
}
