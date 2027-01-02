// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { dialog } from "electron";
import type { Desktop } from "../desktop";

export function releaseMenu(desktop: Desktop, checkNow?: () => void) {
  const stats = { crashes: 0 };
  let launch = 0;
  desktop.window?.webContents.once("did-finish-load", () => {
    launch = Math.round(performance.now());
  });
  desktop.window?.webContents.on("render-process-gone", (_, details) => {
    if (details.reason !== "clean-exit") stats.crashes++;
  });

  return {
    label: "Help",
    submenu: [
      ...(checkNow ? [{ label: "Check for Updates", click: checkNow }] : []),
      {
        label: "App Health",
        click: () => dialog.showMessageBox({
          message: "This session on this computer",
          detail: [
            `Time to first page: ${launch} ms`,
            `Window crashes: ${stats.crashes}`,
          ].join("\n"),
        }),
      },
    ],
  };
}
