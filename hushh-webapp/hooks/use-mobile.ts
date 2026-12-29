import { useSyncExternalStore } from "react"

const MOBILE_BREAKPOINT = 768

const listeners = new Set<() => void>()
let source: typeof window.matchMedia | null = null
let mobile = false

/**
 * One answer for the whole app, kept current by one listener. Reading the
 * width forces the browser to finish every pending style, so a component that
 * reads it while a screen opens makes that screen late.
 */
function readMobile(): boolean {
  if (source === window.matchMedia) return mobile
  source = window.matchMedia
  mobile = window.innerWidth < MOBILE_BREAKPOINT
  window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 0.02}px)`).addEventListener("change", () => {
    mobile = window.innerWidth < MOBILE_BREAKPOINT
    listeners.forEach((notify) => notify())
  })
  return mobile
}

function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => listeners.delete(notify)
}

export function useIsMobile() {
  return useSyncExternalStore(subscribe, readMobile, () => false)
}
