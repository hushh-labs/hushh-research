import { normalizeStaticExportPathname } from "@/lib/navigation/routes";

/**
 * The top bar is shared by every screen, but while two screens slide, each one
 * needs its own: the page that leaves takes its title with it. React shows only
 * the bar of the current route, so the last one of each route is kept as a dead
 * copy. It has no handlers, and it is dropped with the kept pages.
 */
const BAR = "[data-app-top-bar]:not([data-top-bar-copy])";
const KEPT_BARS = 8;
/**
 * Where a copy goes. Added straight after the tabs it would become the last
 * child in their place, and Safari then restyles every tab: 75 ms as a slide
 * starts and again as it ends. Render this empty element last in the parent.
 */
const SLOT = ":scope > [data-top-bar-travel]";
const kept = new Map<string, { bar: HTMLElement; parent: HTMLElement }>();

export function liveTopBar(): HTMLElement | null {
  return document.querySelector<HTMLElement>(BAR);
}

/** Call before React changes the route's DOM. */
export function keepTopBar(pathname: string): void {
  const path = normalizeStaticExportPathname(pathname);
  const live = liveTopBar();
  kept.delete(path);
  if (!live?.parentElement) return;
  const bar = live.cloneNode(true) as HTMLElement;
  bar.dataset.topBarCopy = "";
  bar.inert = true;
  bar.setAttribute("aria-hidden", "true");
  bar.style.removeProperty("transform");
  for (const node of bar.querySelectorAll("[id]")) node.removeAttribute("id");
  kept.set(path, { bar, parent: live.parentElement });
  if (kept.size > KEPT_BARS) kept.delete(kept.keys().next().value!);
}

/** Put the kept bar of a route on screen, beside the live one or inside `layer`. */
export function showKeptTopBar(pathname: string, layer?: HTMLElement): HTMLElement | null {
  const entry = kept.get(normalizeStaticExportPathname(pathname));
  const parent = layer ?? entry?.parent;
  if (!entry || !parent?.isConnected) return null;
  entry.bar.remove();
  (parent.querySelector(SLOT) ?? parent).append(entry.bar);
  return entry.bar;
}

export function clearKeptTopBars(): void {
  for (const { bar } of kept.values()) bar.remove();
  kept.clear();
}
