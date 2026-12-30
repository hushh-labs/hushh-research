export default function KeySkipPhone() {
  return (
    <>
      <defs>
        <radialGradient id="kpskipW" gradientUnits="userSpaceOnUse" cx="230" cy="-225.5" r="560">
          <stop offset="0.96964" stopColor="#b8894d" />
          <stop offset="1.00000" stopColor="#9a6f33" />
        </radialGradient>
      </defs>
      <path
        d="M327 256.1L339.6 255.4L351.8 252.5L363.9 249.3L376 245.8L387.9 242L399.1 236L406.6 247L422 297L401.5 301.5L388.4 305.7L375.1 309.6L361.8 313.1L348.4 316.3L327.4 319.1L319.5 267.1Z"
        fill="#3f2610"
        fillOpacity="0.3"
        stroke="#3f2610"
        strokeOpacity="0.3"
        strokeWidth="12"
        strokeLinejoin="round"
        style={{ filter: 'blur(4.5px)' }}
      />
      <path
        d="M327 256.1L339.6 255.4L351.8 252.5L363.9 249.3L376 245.8L387.9 242L399.1 236L403.6 243.2L419 290L401.5 294.5L388.4 298.7L375.1 302.6L361.8 306.1L348.4 309.3L330.4 312.1L322.5 263.2Z"
        fill="url(#kpskipW)"
        stroke="url(#kpskipW)"
        strokeWidth="8.8"
        strokeLinejoin="round"
      />
    </>
  );
}
