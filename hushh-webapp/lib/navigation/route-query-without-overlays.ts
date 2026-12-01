import {
  PROFILE_PANE_DETAIL_QUERY,
  PROFILE_PANE_PANEL_QUERY,
  PROFILE_PANE_QUERY,
} from "@/lib/navigation/profile-pane";

const TRANSIENT_OVERLAY_QUERY_KEYS = [
  PROFILE_PANE_QUERY,
  PROFILE_PANE_PANEL_QUERY,
  PROFILE_PANE_DETAIL_QUERY,
] as const;

type SearchParamsLike =
  | URLSearchParams
  | { toString(): string }
  | string
  | null
  | undefined;

/**
 * Strips transient shell-overlay query parameters (such as the Profile pane)
 * so route-level shells, breadcrumbs, and runtime providers keep stable memo
 * identities while overlays slide open, navigate internally, or close.
 */
export function stripTransientOverlaySearchString(
  searchParams: SearchParamsLike,
): string {
  if (!searchParams) return "";
  const raw =
    typeof searchParams === "string"
      ? searchParams.replace(/^\?/, "")
      : searchParams.toString();
  if (!raw) return "";
  let touchesOverlay = false;
  for (const key of TRANSIENT_OVERLAY_QUERY_KEYS) {
    if (raw.includes(`${key}=`)) {
      touchesOverlay = true;
      break;
    }
  }
  if (!touchesOverlay) return raw;
  const next = new URLSearchParams(raw);
  for (const key of TRANSIENT_OVERLAY_QUERY_KEYS) {
    next.delete(key);
  }
  return next.toString();
}
