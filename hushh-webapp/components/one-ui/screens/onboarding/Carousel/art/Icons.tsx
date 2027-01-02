const LINES = {
  sound: <path d="M4 9.800v4.400h3.200L11.500 18V6L7.200 9.800zM15 9.300a4 4 0 0 1 0 5.400m2.600-8a7.600 7.600 0 0 1 0 10.600" />,
  calendar: (
    <>
      <rect x="3.5" y="5" width="17" height="16" rx="3" />
      <path d="M7.5 3v4m9-4v4M4 10h16m-12 4h1m6 0h1m-8 3h1" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="m4 7 8 6 8-6" />
    </>
  ),
  folder: <path d="M3.5 8a2.5 2.5 0 0 1 2.5-2.5h3.4l2.2 2.4H18a2.5 2.5 0 0 1 2.5 2.5v6A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.500-2.5z" />,
  file: <path d="M7 3.500h6.500L18.500 8.500V18a2.500 2.500 0 0 1-2.500 2.500H7.500A2 2 0 0 1 5.500 18.500V5A1.500 1.500 0 0 1 7 3.500zM13.500 3.500v5h5M9 13h6m-6 3.500h4" />,
  pin: (
    <>
      <path d="M12 21c-4.500-5-7-8.400-7-11.500a7 7 0 0 1 14 0c0 3.100-2.500 6.500-7 11.500z" />
      <circle cx="12" cy="9.500" r="2.400" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10" width="14" height="11" rx="3" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2" />
    </>
  ),
  check: <path d="m5 12.5 4.6 4.5L19 7.5" strokeWidth="2.2" />,
  stop: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="m9.2 9.2 5.6 5.6m0-5.6-5.6 5.6" />
    </>
  ),
};

export type IconName = keyof typeof LINES | 'avatar';

/** The small picture at the end of a banner. */
export const Icon = ({ name }: { name: IconName }) =>
  name === 'avatar' ? (
    <>
      <circle cx="10" cy="-10" r="10" fill="#faf6ef" />
      <text x="10" y="-5" textAnchor="middle" fontSize="14" fontWeight="700" fill="#353432">
        M
      </text>
    </>
  ) : (
    <g transform="translate(0 -19) scale(.75)" fill="none" stroke="#fff8ee" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {LINES[name]}
    </g>
  );
