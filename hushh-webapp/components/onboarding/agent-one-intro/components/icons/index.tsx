import type { ReactNode, SVGProps } from 'react';

/** Line icons on a 24 x 24 grid, with round ends. */
const SHAPES = {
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
  lock: (
    <>
      <rect x="5" y="10" width="14" height="11" rx="3" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2" />
    </>
  ),
  sound: <path d="M4 9.8v4.4h3.2L11.5 18V6L7.2 9.8zM15 9.3a4 4 0 0 1 0 5.4m2.6-8a7.6 7.6 0 0 1 0 10.6" />,
  folder: (
    <path d="M3.5 8a2.5 2.5 0 0 1 2.5-2.5h3.4l2.2 2.4H18a2.5 2.5 0 0 1 2.5 2.5v6A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5z" />
  ),
  document: (
    <path d="M7 3.5h6.5L18.5 8.5V18a2.5 2.5 0 0 1-2.5 2.5H7.5A2 2 0 0 1 5.5 18.5V5A1.5 1.5 0 0 1 7 3.5zM13.5 3.5v5h5M9 13h6m-6 3.5h4" />
  ),
  pin: (
    <>
      <path d="M12 21c-4.5-5-7-8.4-7-11.5a7 7 0 0 1 14 0c0 3.1-2.5 6.5-7 11.5z" />
      <circle cx="12" cy="9.5" r="2.4" />
    </>
  ),
  check: <path d="m5 12.5 4.6 4.5L19 7.5" />,
  stop: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="m9.2 9.2 5.6 5.6m0-5.6-5.6 5.6" />
    </>
  ),
  arrow: <path d="M4 12h15M13 5l7 7-7 7" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof SHAPES;

/** The shape alone, for a drawing that sets its own line. */
export const iconShape = (name: IconName): ReactNode => SHAPES[name];

export function Icon({ name, ...props }: { name: IconName } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      {SHAPES[name]}
    </svg>
  );
}
