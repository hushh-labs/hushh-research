/**
 * Every word and link of the onboarding. Change text here.
 *
 * - Headline: at most two short lines. The thin drawing lines around it were drawn for these exact
 *   words, so a changed headline shows without them until new ones are drawn (see Headline/guides.ts).
 * - Banners: one or two short lines each. The cloth takes its length from the words by itself.
 */
import type { IconName } from './components/icons';
import type { Tone } from './theme/colors';

/** Words of a headline. The one with `mark` gets the plum box. */
export type HeadlinePart = string | { mark: string };

export interface HeadlineText {
  /** The two lines on a phone. A desktop shows them as one line. */
  lines: readonly (readonly HeadlinePart[])[];
  /** The desktop line, when its words should be split another way. */
  wide?: readonly HeadlinePart[];
}

export interface PillText {
  id: 'time' | 'mail' | 'access';
  label: string;
  icon: IconName;
  tone: Tone;
}

export interface BannerText {
  icon: IconName | 'initial';
  /** One letter for the round badge, when `icon` is "initial". */
  initial?: string;
  first: string;
  second: string;
  /** Something the person says: both lines are bold and start at the same place. */
  isQuote?: boolean;
  tone: Tone;
}

export interface Slide {
  id: string;
  headline: HeadlineText;
  /** Two short lines on a phone, one line on a desktop. */
  text: readonly [string, string];
  /** You ask (copper), One works (grape), it is done (berry). */
  banners: readonly [BannerText, BannerText, BannerText];
}

export const INTRO = {
  headline: {
    lines: [['Your', { mark: 'private' }, 'AI agent'], ['for everyday life.']],
    wide: ['Your', { mark: 'private' }, 'AI agent for everyday life.'],
  },
  pills: [
    { id: 'time', label: 'Find a time', icon: 'calendar', tone: 'berry' },
    { id: 'mail', label: 'Catch me up', icon: 'mail', tone: 'grape' },
    { id: 'access', label: 'My access', icon: 'lock', tone: 'copper' },
  ],
  start: ['Create', 'your', 'One'],
  links: {
    left: { label: 'Research', href: '/research' },
    below: { label: 'Blog', href: '/blog' },
    right: { label: 'Developers', href: '/developers' },
  },
} as const satisfies {
  headline: HeadlineText;
  pills: readonly PillText[];
  start: readonly string[];
  links: Record<'left' | 'below' | 'right', { label: string; href: string }>;
};

export const SLIDES: readonly Slide[] = [
  {
    id: 'plan',
    headline: { lines: [['One plans'], ['your', { mark: 'day.' }]] },
    text: ['One is your personal AI agent.', 'Just ask. It finds time and writes replies.'],
    banners: [
      { icon: 'sound', first: '“Find time to', second: 'meet Sam.”', isQuote: true, tone: 'copper' },
      { icon: 'calendar', first: '10:30 AM', second: 'You are free', tone: 'grape' },
      { icon: 'mail', first: 'Reply to Sam', second: 'You press send', tone: 'berry' },
    ],
  },
  {
    id: 'find',
    headline: { lines: [['One finds'], ['your', { mark: 'files.' }]] },
    text: ['Ask for a bill, a statement or a note.', 'One finds it, so you don’t have to search.'],
    banners: [
      { icon: 'sound', first: '“Where is my', second: 'phone bill?”', isQuote: true, tone: 'copper' },
      { icon: 'folder', first: 'Looking for it', second: 'Files and notes', tone: 'grape' },
      { icon: 'document', first: 'Phone bill', second: 'Here it is', tone: 'berry' },
    ],
  },
  {
    id: 'touch',
    headline: { lines: [['One keeps'], ['you in', { mark: 'touch.' }]] },
    text: ['Send a message or share where you are,', 'only with people you choose.'],
    banners: [
      { icon: 'sound', first: '“Tell Mum I’m', second: 'on my way.”', isQuote: true, tone: 'copper' },
      { icon: 'pin', first: 'Location shared', second: 'For 1 hour', tone: 'grape' },
      { icon: 'initial', initial: 'M', first: 'Mum', second: 'See you soon!', tone: 'berry' },
    ],
  },
  {
    id: 'decide',
    headline: { lines: [['One always'], [{ mark: 'asks' }, 'you first.']] },
    text: ['Nothing is shared until you say yes.', 'You can stop it anytime.'],
    banners: [
      { icon: 'lock', first: '“Can Sam see', second: 'this file?”', isQuote: true, tone: 'copper' },
      { icon: 'check', first: 'You say yes', second: 'For 7 days only', tone: 'grape' },
      { icon: 'stop', first: 'Stop sharing', second: 'Anytime you like', tone: 'berry' },
    ],
  },
];

export const CAROUSEL = {
  next: ['Next'],
  /** The main button on the last slide. */
  finish: ['Get', 'started'],
  back: 'Back',
  skip: 'Skip',
  stepLabel: (step: number, total: number) => `Screen ${step} of ${total}`,
} as const;
