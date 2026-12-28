import { toast } from "sonner";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { openProfilePane, profileConnectorsLocation } from "@/lib/navigation/profile-pane";

let shown: string | number | undefined;

/** Google Drive in Connectors, over the screen the owner is on. Back returns here. */
export function openDriveConnector(): void {
  openProfilePane(window.location.pathname, window.location.search, profileConnectorsLocation("google_drive"), { returnsToOrigin: true });
}

/**
 * The one thing Calendar says when someone opens a Drive item and Drive is not connected. It shows only
 * on that tap, and a second tap replaces the notice, so there is never more than one on screen.
 */
export function notifyConnectDrive(): void {
  if (shown !== undefined) toast.dismiss(shown);
  shown = morphyToast.info("Please connect your Drive connector.", {
    duration: 8_000, action: { label: "Connect", onClick: openDriveConnector },
  });
}
