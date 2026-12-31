// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Whether One may read where this computer is. Unavailable means the system can't tell. */
export type LocationAccess = "prompt" | "granted" | "denied" | "unavailable";

export interface DesktopLocationBridge {
  access(): Promise<LocationAccess>;
  /** Asks again after a no. Otherwise it opens the system's location settings. */
  change(): Promise<LocationAccess>;
}
