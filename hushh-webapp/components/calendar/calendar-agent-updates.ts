import { openProfilePane } from "@/lib/navigation/profile-pane";

/** Agent updates in Profile, over the screen the owner is on. Back returns here. */
export function openAgentUpdates(): void {
  openProfilePane(window.location.pathname, window.location.search, { panel: "software-updates", detail: null }, { returnsToOrigin: true });
}
