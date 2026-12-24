import type { ComponentType, SVGProps } from 'react';
import { CalendarIcon, LockIcon, MailIcon } from './icons';

export interface PillContent {
  id: 'time' | 'mail' | 'access';
  label: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
}

export interface LinkContent {
  label: string;
  href: string;
  /** Long words sit a little closer, to keep air at the sides of the key. */
  tight?: boolean;
}

/** All wording and links of the screen. */
export const INTRO_CONTENT = {
  /** Changing these words? Re-measure `Headline/guides.ts` too. */
  headline: {
    before: 'Your',
    keyWord: 'private',
    after: ['AI agent', 'for everyday life.'],
  },
  pills: [
    { id: 'time', label: 'Find a time', Icon: CalendarIcon },
    { id: 'mail', label: 'Catch me up', Icon: MailIcon },
    { id: 'access', label: 'My access', Icon: LockIcon },
  ],
  links: {
    left: { label: 'Research', href: '/research' },
    below: { label: 'Blog', href: '/blog' },
    right: { label: 'Developers', href: '/developers', tight: true },
  },
} as const satisfies {
  headline: { before: string; keyWord: string; after: readonly string[] };
  pills: readonly PillContent[];
  links: Record<'left' | 'below' | 'right', LinkContent>;
};
