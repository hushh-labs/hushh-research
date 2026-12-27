import { ROUTES } from "@/lib/navigation/routes";

function pathOnly(href: string): string {
  return href.split(/[?#]/, 1)[0] || "/";
}

/**
 * One's apps in the order the app switcher lists them, as paths only.
 *
 * The route driver runs in the shell, so it reads this list instead of the
 * capability registry and its icons. A test keeps the two in the same order.
 */
export const SIBLING_ROUTE_ORDER: readonly string[] = [
  ROUTES.ONE_GOALS,
  ROUTES.ONE_MESSAGES,
  pathOnly(ROUTES.KAI_HOME),
  ROUTES.ONE_WALLET,
  ROUTES.ONE_LOCATION,
  ROUTES.GMAIL,
  ROUTES.CALENDAR,
  ROUTES.ONE_KYC,
  ROUTES.ONE_IDENTITY_VERIFICATION,
  ROUTES.PKM,
  ROUTES.CONSENTS,
  ROUTES.ONE_FILES,
  ROUTES.ONE_MARKETPLACE,
  ROUTES.CONNECTED_SYSTEMS,
  ROUTES.ONE_PUPPY,
];

/** Position of the app that owns `pathname`, or -1 when no app owns it. */
export function siblingRouteIndex(pathname: string): number {
  return SIBLING_ROUTE_ORDER.findIndex(
    (route) => pathname === route || pathname.startsWith(`${route}/`),
  );
}
