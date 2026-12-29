export default function EmptyFiles() {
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
        <rect className="a" width="8" height="5" x="14" y="17" rx="1" />
        <path d="M10 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v2.5" />
        <path className="a" d="M20 17v-2a2 2 0 1 0-4 0v2" />
      </svg>
    </>
  );
}
