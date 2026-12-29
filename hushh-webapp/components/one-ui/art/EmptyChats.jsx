export default function EmptyChats() {
  return (
    <>
      <defs>
        <linearGradient id="fade" x1="-150" y1="0" x2="150" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#8c6a2b" stopOpacity="0" />
          <stop offset="0.3" stopColor="#8c6a2b" stopOpacity="0.7" />
          <stop offset="0.7" stopColor="#8c6a2b" stopOpacity="0.7" />
          <stop offset="1" stopColor="#8c6a2b" stopOpacity="0" />
        </linearGradient>
      </defs>

      <path d="M-150 -22H150M-150 22H150" stroke="url(#fade)" strokeWidth=".8" />
      <path d="M-22 -30V30M22 -30V30" stroke="#8c6a2b" strokeWidth=".8" strokeOpacity=".7" />
      <circle r="25" stroke="#8c6a2b" strokeWidth=".8" strokeOpacity=".85" />

      <g fill="#fff8ee" stroke="#8c6a2b" strokeWidth=".8">
        <circle cx="-22" cy="-22" r="1.8" />
        <circle cx="-22" cy="22" r="1.8" />
        <circle cx="22" cy="-22" r="1.8" />
        <circle cx="22" cy="22" r="1.8" />
      </g>
      <svg
        className="i"
        x="-14"
        y="-14"
        width="28"
        height="28"
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path className="a" d="m21 21-4.34-4.34" />
        <circle cx="11" cy="11" r="8" />
      </svg>
    </>
  );
}
