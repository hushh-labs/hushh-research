import { useSyncExternalStore } from 'react';

/** Every weight the screens are set in, at the size their words are measured at. */
const FACES = [400, 600, 700].map((weight) => `${weight} 14px 'Plus Jakarta Sans'`);

function subscribe(onChange: () => void) {
  const { fonts } = document;
  fonts?.addEventListener?.('loadingdone', onChange);
  return () => fonts?.removeEventListener?.('loadingdone', onChange);
}

let ready = false;

function isReady() {
  ready ||= FACES.every((face) => document.fonts?.check?.(face) ?? true);
  return ready;
}

/** Whether words can be measured in their own font yet. */
export const useFontReady = () => useSyncExternalStore(subscribe, isReady, () => false);

/** Loads the weights a later screen needs, so its words never change their font in view. */
export function loadFonts() {
  for (const face of FACES) void document.fonts?.load?.(face).catch(() => undefined);
}
