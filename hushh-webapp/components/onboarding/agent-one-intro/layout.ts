/** The two compositions of this screen. Every part reads its own numbers for each. */
export type IntroLayout = 'phone' | 'desktop';

/** Phones narrower than the 390px design get narrower keys, so no label is cut off. */
export type KeyboardSize = IntroLayout | 'compact';

export const DESKTOP_QUERY = '(min-width: 720px)';
export const COMPACT_QUERY = '(max-width: 389px)';
