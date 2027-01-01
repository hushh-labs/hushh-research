import { desktopAccount } from "@/lib/desktop/account";

/** The One desktop app opens provider pages in the system browser. These calls tell
 * it which One page the provider comes back to. Everywhere else they do nothing. */

/** A provider came back and no popup was waiting for it. The detail is a One path. */
export const DESKTOP_RETURN_EVENT = "hushh:desktop-return";

/** `back` is a One path. Its query names what the provider must bring back. */
async function expectReturn(to: string, back: string, popup: boolean): Promise<boolean> {
  const desktop = desktopAccount();
  if (!desktop) return false;
  const page = new URL(back, window.location.origin);
  const accepted = await desktop.expectReturn({
    to, back: page.pathname, match: Object.fromEntries(page.searchParams), popup,
  });
  if (!accepted) throw new Error("The desktop app could not open this page.");
  return true;
}

/** Call it before a popup leaves for `to`. */
export async function expectPopupReturn(to: string, back: string): Promise<void> {
  await expectReturn(to, back, true);
}

/**
 * Leaves for a provider page, as a browser does. The desktop app keeps One open
 * and unlocked instead, so it answers true and the caller releases its button.
 */
export async function leaveForProvider(to: string, back: string): Promise<boolean> {
  if (await expectReturn(to, back, false)) return true;
  window.location.assign(to);
  return false;
}

/** The same, for flows that open a new tab in a browser. */
export async function openProviderTab(to: string, back: string): Promise<void> {
  if (!(await expectReturn(to, back, false))) window.open(to, "_blank", "noopener,noreferrer");
}
