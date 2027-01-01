// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, dialog, net } from "electron";
import { freemem } from "node:os";
import path from "node:path";

import type { Desktop } from "../desktop";
import { verifyCatalog } from "./catalog";
import { readGraphics } from "./computer";
import { serverSelection } from "./own-server";
import { LocalModels } from "./local-models";

const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "mac",
  win32: "win",
  linux: "linux",
};

/** What createLocalEngine needs to find the models and the server. */
export const modelFolders = () => ({
  dataDir: path.join(app.getPath("userData"), "models"),
  engineDir: app.isPackaged
    ? path.join(process.resourcesPath, "engine")
    : path.join(app.getAppPath(), "engine", `${SYSTEMS[process.platform]}-${process.arch}`),
});

/** A Mac counts files it could drop at any time as used. */
function freeMemory() {
  if (process.platform !== "darwin") return freemem();
  const { free, fileBacked = 0, purgeable = 0 } = process.getSystemMemoryInfo();
  return (free + fileBacked + purgeable) * 1024;
}

/** A damaged list cannot authorize downloads. */
function catalogOrNothing() {
  try {
    return verifyCatalog();
  } catch (error) {
    console.error("The list of models can't be used.", error);
    return { catalog: [], expiresAtMs: 0 };
  }
}

export function addModels(desktop: Desktop) {
  const { dataDir, engineDir } = modelFolders();
  const models = new LocalModels({
    dataDir,
    ...catalogOrNothing(),
    readGraphics: () => readGraphics(engineDir).catch(() => null),
    freeMemory,
    request: net.fetch as typeof fetch,
    onStatus: (status) => desktop.tell("models:status", status),
  });
  desktop.answer("models:status", () => models.look());
  desktop.answer("models:download", (id) => models.download(id));
  desktop.answer("models:download-vision", (id) => models.downloadVision(id));
  desktop.answer("models:cancel-download", () => models.cancelDownload());
  desktop.answer("models:remove", (id) => models.remove(id));
  desktop.answer("models:select", (id) => models.select(id));
  desktop.answer("models:use-server", async (port, id) => {
    if (port === null && id === null) {
      await models.useServer(null);
      return true;
    }
    const server = serverSelection(port, id);
    const session = models.serverSession;
    const owner = desktop.window;
    if (!owner || owner.isDestroyed()) return false;
    const { response } = await dialog.showMessageBox(owner, {
      type: "warning",
      message: `Use ${server.id} on 127.0.0.1:${server.port} until One locks?`,
      detail: "This program receives your chats, files and scheduled requests. It could share them. Only use a server you trust.",
      buttons: ["Cancel", "Use my server"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1 || session !== models.serverSession || owner.isDestroyed() || owner !== desktop.window)
      return false;
    await models.useServer(server);
    return true;
  });
  desktop.onQuit(() => void models.cancelDownload());
  return models;
}
