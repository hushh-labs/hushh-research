import { useSyncExternalStore } from 'react';
import { fitToWindow, type Device, type Fit } from '../device';

function subscribe(onChange: () => void) {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
}

/** How the layout fits the window right now. On the server it matches the phone design size. */
export function useFit(device: Device): Fit {
  const width = useSyncExternalStore(subscribe, () => window.innerWidth, () => 390);
  const height = useSyncExternalStore(subscribe, () => window.innerHeight, () => 844);
  return fitToWindow(device, width, height);
}
