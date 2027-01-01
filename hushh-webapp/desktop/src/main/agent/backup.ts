// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, dialog } from "electron";
import path from "node:path";

import type { Desktop } from "../desktop";
import type { AgentCall } from "./process";

const filters = [{ name: "One backup", extensions: ["onebackup"] }];

/** Asks the person for the files. A page never names one, so it can't read or replace others. */
export function addBackup(
  desktop: Desktop,
  vaultFolder: string,
  ask: (name: AgentCall, args: unknown[]) => Promise<unknown>,
) {
  let chosen: string | null = null;

  desktop.answer("vault:back-up", async () => {
    const day = new Date().toLocaleDateString("sv");
    const { filePath } = await dialog.showSaveDialog(desktop.window!, {
      title: "Save a backup",
      defaultPath: path.join(app.getPath("documents"), `One ${day}.onebackup`),
      filters,
    });
    if (!filePath) return null;
    if (path.resolve(path.dirname(filePath)) === path.resolve(vaultFolder)) throw new Error("BACKUP_PLACE");
    return (await ask("vault:back-up", [filePath])) as string;
  });

  desktop.answer("vault:choose-backup", async () => {
    const { filePaths } = await dialog.showOpenDialog(desktop.window!, {
      title: "Choose a backup",
      defaultPath: app.getPath("documents"),
      filters: [...filters, { name: "All files", extensions: ["*"] }],
      properties: ["openFile"],
    });
    if (!filePaths[0]) return null;
    chosen = filePaths[0];
    return path.basename(chosen);
  });

  desktop.answer("vault:restore", async (proof) => {
    if (!chosen) throw new Error("BACKUP_MISSING");
    return (await ask("vault:restore", [chosen, proof])) as boolean;
  });
}
