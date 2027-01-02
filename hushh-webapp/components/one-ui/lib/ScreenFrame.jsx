'use client';

import { useLayoutEffect, useState } from 'react';
import { claimFixedTopSurface } from '@hushh/morphy/ui/ambient-chrome';
import PhoneFit from './PhoneFit';

/** From this width on, a screen shows its desktop design. The chat needs a little more room than the others. */
export const desktopFrom = (name) => (name.startsWith('Chat') ? 820 : 760);

/**
 * Shows one screen: its phone design or its desktop design, by the width of the window.
 *   import * as login from '@/components/one-ui/screens/onboarding/Flow1Login';
 *   <ScreenFrame name="Flow1Login" screen={login} />
 * Until the window is measured it is a plain sheet of the paper color, so a page made on a server never differs from the browser.
 * Every other prop goes to the screen, where `renderVals()` can read it as `this.props`.
 */
export default function ScreenFrame({ name, screen, device, ...data }) {
  const tone = screen.surfaceTone ?? 'light';
  useLayoutEffect(() => claimFixedTopSurface(tone), [tone]);
  const [kind, setKind] = useState('');
  useLayoutEffect(() => {
    const measure = () => setKind(device || (window.innerWidth >= desktopFrom(name) ? 'desktop' : 'phone'));
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [device, name]);

  if (!kind) return <div style={{ height: '100dvh', background: '#faf6f0' }} />;
  const { Phone, Desktop } = screen;
  // the key makes every screen start fresh, so its way in plays each time
  if (kind === 'desktop') return <Desktop key={name + ' desktop'} {...data} />;
  // The splash and sign-in screens size themselves to the viewport.
  if (name === 'Intro' || name === 'Flow1Login') return <Phone {...data} />;
  return <PhoneFit><Phone key={name + ' phone'} {...data} /></PhoneFit>;
}
