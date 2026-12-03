/** The Invitations glyph set, drawn on the same 24px grid and stroke as the approved Calendar design. */
const PATHS = {
  invite: <><rect x="3" y="5" width="18" height="14" rx="3" /><path d="m4 7 8 6 8-6" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 6.5V12l3.5 2" /></>,
  video: <><rect x="2" y="6" width="14" height="12" rx="3" /><path d="m16 10 6-3v10l-6-3" /></>,
  calendar: <><rect x="3" y="5" width="18" height="16" rx="3" /><path d="M7.5 2.7v5m9-5v5M3 10h18" /></>,
  people: <><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20v-2a6.5 6.5 0 0113 0v2m1-15a3.5 3.5 0 010 6.5m2 3a5 5 0 013 5" /></>,
  check: <path d="m4 12 5 5L20 6" />,
  chevron: <path d="m9 5 7 7-7 7" />,
} as const;

export type InvitationGlyphName = keyof typeof PATHS;

export function InvitationGlyph({ name, size = 18 }: { name: InvitationGlyphName; size?: number }) {
  return <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{PATHS[name]}</svg>;
}
