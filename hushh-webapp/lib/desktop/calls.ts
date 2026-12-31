// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { LocalModelsBridge, LocalModelsStatus } from "./models";
import type { DesktopKeyringStatus } from "./runtime";

/**
 * Every call One's pages can make to the desktop app, by its channel name. The app answers it with
 * `desktop.answer`, and the preload exposes it. Give each call one narrow purpose.
 */
export interface DesktopCalls {
  "keyring:status"(): DesktopKeyringStatus;
  "models:status": LocalModelsBridge["getStatus"];
  "models:download": LocalModelsBridge["download"];
  "models:cancel-download": LocalModelsBridge["cancelDownload"];
  "models:remove": LocalModelsBridge["remove"];
  "models:select": LocalModelsBridge["select"];
}

/** Everything the desktop app tells One's pages without being asked, such as download progress. */
export interface DesktopEvents {
  "models:status": LocalModelsStatus;
}
