import { useSyncExternalStore } from 'react';
import { DESIGN_SIZE, fitToWindow, type Device, type Fit } from '../device';

function subscribe(onChange: () => void) {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
}

/** How the layout fits the window right now. On the server it matches each device's design size. */
export function useFit(device: Device): Fit {
  const fallback = DESIGN_SIZE[device];
  const width = useSyncExternalStore(subscribe, () => window.innerWidth, () => fallback.width);
  const height = useSyncExternalStore(subscribe, () => window.innerHeight, () => fallback.height);
  return fitToWindow(device, width, height);
}
