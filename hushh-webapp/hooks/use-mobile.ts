import { useSyncExternalStore } from "react"

const MOBILE_BREAKPOINT = 768

const listeners = new Set<() => void>()
let source: typeof window.matchMedia | null = null
let mobile = false

function update() {
  const next = window.innerWidth < MOBILE_BREAKPOINT
  if (next === mobile) return
  mobile = next
  listeners.forEach((notify) => notify())
}

/**
 * One answer for the whole app, checked again on every resize. Reading the
 * width forces the browser to finish every pending style, so a component that
 * reads it while a screen opens makes that screen late.
 */
function readMobile(): boolean {
  if (source === window.matchMedia) return mobile
  source = window.matchMedia
  mobile = window.innerWidth < MOBILE_BREAKPOINT
  window.addEventListener("resize", update)
  window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`).addEventListener("change", update)
  return mobile
}

function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => listeners.delete(notify)
}

export function useIsMobile() {
  return useSyncExternalStore(subscribe, readMobile, () => false)
}
