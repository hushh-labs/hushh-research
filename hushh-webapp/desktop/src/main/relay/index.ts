// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, net, safeStorage } from "electron";

import type { LocalModelsStatus } from "../../../../lib/desktop/models";
import type {
  RelayEnrollInput,
  RelayPairInput,
  RelayStatus,
  RelayTrayAvailability,
} from "../../../../lib/desktop/relay";
import type { Account } from "../account/account";
import type { Desktop } from "../desktop";
import type { LocalModels } from "../models/local-models";
import type { ModelHost } from "../models/model-host";
import { keyringBackend } from "../vault/keyring";
import { RelayPairingStore } from "./pairing";
import { RelayController } from "./relay-controller";
import { applyOpenAtLogin, RelaySettingsStore } from "./settings";

export interface AddRelayOptions {
  desktop: Desktop;
  account: Account;
  models: LocalModels;
  modelHost: ModelHost;
  vault: { unlocked: boolean };
  getTrayAvailability(): RelayTrayAvailability;
  onStatus?(status: RelayStatus): void;
}

export function addRelay(options: AddRelayOptions): RelayController {
  const { desktop, account, models, modelHost, vault } = options;
  const userDataDir = app.getPath("userData");
  let cachedModels: LocalModelsStatus | null = null;

  const settings = new RelaySettingsStore(userDataDir);
  const pairing = new RelayPairingStore(userDataDir, keyringBackend, {
    encryptString: (plaintext) => safeStorage.encryptString(plaintext),
    decryptString: (ciphertext) => safeStorage.decryptString(ciphertext),
  });

  const controller = new RelayController({
    settings,
    pairing,
    engine: modelHost.engineFor("relay"),
    hubOrigin: ONE_SITE,
    fetchFn: net.fetch as typeof fetch,
    platform: process.platform,
    getModelsStatus: async () => {
      cachedModels = await models.look();
      return cachedModels;
    },
    getCachedModelsStatus: () => cachedModels,
    getKeyringBackend: keyringBackend,
    isVaultUnlocked: () => vault.unlocked,
    stopModel: () => modelHost.stop(),
    applyOpenAtLogin: (enabled) =>
      applyOpenAtLogin(enabled, {
        platform: process.platform,
        executablePath: app.getPath("exe"),
        env: process.env,
        setLoginItemSettings: (value) => app.setLoginItemSettings(value),
      }),
    getTrayAvailability: options.getTrayAvailability,
    onStatus: (status) => {
      desktop.tell("relay:status", status);
      options.onStatus?.(status);
    },
  });

  account.onChange((userId) => {
    if (!userId) controller.setAuthToken(null);
  });

  modelHost.setKeepAlive(() => controller.keepsModelAlive);

  const originalTell = desktop.tell.bind(desktop);
  desktop.tell = ((name: Parameters<typeof desktop.tell>[0], message: unknown) => {
    if (name === "models:status") {
      cachedModels = message as LocalModelsStatus;
      controller.handleModelsStatus(cachedModels);
    }
    return originalTell(name as never, message as never);
  }) as typeof desktop.tell;

  desktop.answer("relay:status", () => controller.getStatus());
  desktop.answer("relay:set-enabled", (enabled) => controller.setEnabled(enabled === true));
  desktop.answer("relay:set-open-at-login", (enabled) => controller.setOpenAtLogin(enabled === true));
  desktop.answer("relay:mark-open-at-login-offered", () => controller.markOpenAtLoginOffered());
  desktop.answer("relay:set-auth-token", async (token) => {
    controller.setAuthToken(typeof token === "string" ? token : null);
  });
  desktop.answer("relay:enroll", (input) => {
    if (!input || typeof input !== "object") throw new Error("ARGUMENT_INVALID");
    const rec = input as Record<string, unknown>;
    if (typeof rec.idToken !== "string" || typeof rec.deviceId !== "string") {
      throw new Error("ARGUMENT_INVALID");
    }
    return controller.enroll(rec as unknown as RelayEnrollInput);
  });
  desktop.answer("relay:reconnect", () => controller.reconnect());
  desktop.answer("relay:pair", (input) => {
    if (!input || typeof input !== "object") throw new Error("ARGUMENT_INVALID");
    return controller.pair(input as RelayPairInput);
  });
  desktop.answer("relay:unpair", () => controller.unpair());

  desktop.onQuit(() => controller.shutdown());
  void controller.start();
  return controller;
}

export {
  shouldHideOnClose,
  detectTrayAvailability,
  probeLinuxStatusNotifierWatcher,
} from "./settings";
export type { RelayController } from "./relay-controller";
