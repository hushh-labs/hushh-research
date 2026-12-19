"use client";

import { getLocationAccountSettings, LocationAccountSettingsResource } from "@/lib/location/account-settings";
import { subscribeToOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { OneLocationService } from "@/lib/one-location/service";
import { isShareableLocationCircle } from "@/lib/one-location/system-circles";
import {
  clearInflightLocationChatDirectory,
  currentLocationChatDirectoryGeneration,
  discardAllLocationChatDirectories,
  discardLocationChatDirectory,
  getInflightLocationChatDirectory,
  invalidateLocationChatDirectory,
  peekLocationChatDirectory,
  setInflightLocationChatDirectory,
  writeLocationChatDirectoryIfCurrent,
  type LocationChatDirectorySnapshot,
} from "./location-chat-cache-store";

export {
  discardAllLocationChatDirectories,
  discardLocationChatDirectory,
  invalidateLocationChatDirectory,
  peekLocationChatDirectory,
  type LocationChatDirectorySnapshot,
};

let listenerInstalled = false;

function ensureInvalidationListener(): void {
  if (listenerInstalled || typeof window === "undefined") return;
  listenerInstalled = true;
  subscribeToOneLocationStateChanges((event) => {
    if (event.userId) {
      invalidateLocationChatDirectory(event.userId);
    }
  });
}

export async function loadLocationChatDirectory(
  ownerId: string,
  token: string,
  options?: { force?: boolean },
): Promise<LocationChatDirectorySnapshot> {
  ensureInvalidationListener();
  if (!options?.force) {
    const fresh = peekLocationChatDirectory(ownerId);
    if (fresh) return fresh;
    const inflight = getInflightLocationChatDirectory(ownerId);
    if (inflight) return inflight;
  }

  const startedGen = currentLocationChatDirectoryGeneration(ownerId);
  const request = Promise.all([
    OneLocationService.listCircles(token),
    OneLocationService.listRecipientsPage({
      vaultOwnerToken: token,
      page: 1,
      limit: 50,
    }),
  ])
    .then(([circles, recipientsPage]) => {
      const snapshot: LocationChatDirectorySnapshot = {
        circles: (circles ?? []).filter((circle) => isShareableLocationCircle(circle)),
        recipients: (recipientsPage?.items ?? []).filter((person) => person.userId !== ownerId),
        hasMoreRecipients: Boolean(recipientsPage?.hasMore),
        loadedAt: Date.now(),
      };
      writeLocationChatDirectoryIfCurrent(ownerId, startedGen, snapshot);
      return snapshot;
    })
    .finally(() => {
      clearInflightLocationChatDirectory(ownerId, request);
    });

  setInflightLocationChatDirectory(ownerId, request);
  return request;
}

/**
 * Best-effort non-blocking background warm for One Chat Location cards.
 * Eliminates the post-stream HTTP waterfall so clicking/typing Location
 * actions resolves circles, connections, settings, and state in <100ms.
 */
export function warmLocationChatCache(ownerId: string | null | undefined, token: string | null | undefined): void {
  if (!ownerId || !token || typeof window === "undefined") return;
  ensureInvalidationListener();
  if (!peekLocationChatDirectory(ownerId) && !getInflightLocationChatDirectory(ownerId)) {
    void loadLocationChatDirectory(ownerId, token).catch(() => undefined);
  }
  const peekedSettings =
    typeof LocationAccountSettingsResource.peek === "function"
      ? LocationAccountSettingsResource.peek(ownerId)
      : null;
  if (!peekedSettings?.settings) {
    void getLocationAccountSettings(token)
      .then((settings) => {
        if (settings) LocationAccountSettingsResource.write(ownerId, settings);
      })
      .catch(() => undefined);
  }
  if (typeof OneLocationStateResource.load === "function") {
    void OneLocationStateResource.load(ownerId, () => OneLocationService.getState(token)).catch(
      () => undefined,
    );
  }
}
