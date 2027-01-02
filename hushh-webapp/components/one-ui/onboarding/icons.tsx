import type { ReactNode } from 'react';
import s from './onboarding.module.css';
import { cx } from './cx';

// Thin lines in a box of 24. The strokes are in the styles, or in `width` where the design gives its own.
type LineProps = { className?: string; width?: number; children: ReactNode };
const Line = ({ className, width, children }: LineProps) => (
  <svg className={className} aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
);
const icon = (drawing: ReactNode, small = false) => <Line className={cx(s.i, small && s.small)}>{drawing}</Line>;

/* signs that lead somewhere */
export const back = <Line width={2}><path d="m14.5 5.5-6.5 6.5 6.5 6.5" /></Line>;
export const dots = <Line width={2}><path d="M5.5 12h.01M12 12h.01M18.5 12h.01" strokeWidth="3.2" /></Line>;
export const arrow = <Line className={s.arr} width={2}><path d="M4 12h15M13 5l7 7-7 7" /></Line>;
export const onward = <Line className={s.end} width={2}><path d="m9.5 5.5 6.5 6.5-6.5 6.5" /></Line>;
export const down = <Line className={s.end} width={2}><path d="m6 9.5 6 6 6-6" /></Line>;
export const cross = <Line className={cx(s.end, s.shut)} width={2}><path d="m6 6 12 12M18 6 6 18" /></Line>;

/* what a row or a field is about */
export const info = icon(<><circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" /></>);
export const done = icon(<><circle cx="12" cy="12" r="10" /><path d="m16 9-5.5 5.5L8 12" /></>);
export const care = icon(<><circle cx="12" cy="12" r="10" /><line x1="12" x2="12" y1="8" y2="12" /><line x1="12" x2="12.01" y1="16" y2="16" /></>);
export const recover = icon(<><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l4 2" /></>);
export const devices = icon(<><path d="M10 14v4" /><path d="M18 5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h7" /><path d="M7 18h4" /><rect x="15" y="9" width="7" height="12" rx="2" /></>);
export const bin = icon(<><path d="M10 11v6" /><path d="M14 11v6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M3 6h18" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></>);
export const key = icon(<><path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" /><circle cx="16.5" cy="7.5" r=".5" fill="currentColor" /></>);
export const copy = icon(<><rect width="14" height="14" x="8" y="8" rx="2" ry="2" /><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" /></>);
export const download = icon(<><path d="M12 15V3" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /></>);
export const people = icon(<><path d="M18 21a8 8 0 0 0-16 0" /><circle cx="10" cy="8" r="5" /><path d="M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3" /></>);
export const heart = icon(<path d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5" />);
export const invite = icon(<><path d="M2 21a8 8 0 0 1 13.292-6" /><circle cx="10" cy="8" r="5" /><path d="M19 16v6" /><path d="M22 19h-6" /></>);

/* other companies' signs, in their own colors */
const googleSign = (
  <>
    <path fill="#4285F4" d="M22.6 12.2c0-.8-.1-1.5-.2-2.2H12v4.3h5.9a5.1 5.1 0 0 1-2.2 3.3v2.8h3.6c2.1-1.9 3.3-4.8 3.3-8.2z" />
    <path fill="#34A853" d="M12 23c3 0 5.5-1 7.3-2.6l-3.6-2.8a6.7 6.7 0 0 1-9.9-3.5H2.1v2.9A11 11 0 0 0 12 23z" />
    <path fill="#FBBC05" d="M5.8 14.1a6.6 6.6 0 0 1 0-4.2V7H2.1a11 11 0 0 0 0 10z" />
    <path fill="#EA4335" d="M12 5.4c1.6 0 3.1.6 4.2 1.6l3.2-3.1A11 11 0 0 0 2.1 7l3.7 2.9A6.6 6.6 0 0 1 12 5.4z" />
  </>
);
export const googleContacts = <svg className={s.i} aria-hidden="true" viewBox="-2 -2 28 28">{googleSign}</svg>;
