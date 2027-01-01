// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, net, safeStorage } from "electron";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserQuestion } from "../account/ask-browser";
import { deleteTrustedDevice, enrollAndPairDevice, exchangePairApproval, generateDeviceP256KeyPair, RelayEnrollmentError } from "./enrollment";

import type { LocalModelsStatus } from "../../../../lib/desktop/models";
import type {
  RelayStatus,
  RelayTrayAvailability,
} from "../../../../lib/desktop/relay";
import type { Desktop } from "../desktop";
import type { LocalModels } from "../models/local-models";
import type { ModelHost } from "../models/model-host";
import { keyringBackend } from "../vault/keyring";
import { RelayPairingStore } from "./pairing";
import { RelayController } from "./relay-controller";
import { applyOpenAtLogin, RelaySettingsStore } from "./settings";

export interface AddRelayOptions {
  desktop: Desktop;
  models: LocalModels;
  modelHost: ModelHost;
  vault: { unlocked: boolean };
  getTrayAvailability(): RelayTrayAvailability;
  onStatus?(status: RelayStatus): void;
}

export function addRelay(options: AddRelayOptions): RelayController {
  const { desktop, models, modelHost, vault } = options;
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
  const question = new BrowserQuestion();
  desktop.onQuit(() => question.cancel());
  desktop.answer("relay:reconnect", () => controller.reconnect());
  desktop.answer("relay:pair", async (apiKey) => {
    pairing.assertSecureKeyring();
    if (pairing.load()) throw new Error("Disconnect this computer before pairing it again.");
    if (typeof apiKey !== "string" || !apiKey) throw new Error("This build cannot pair a computer.");
    const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
    const keys = generateDeviceP256KeyPair();
    const answer = await question.ask("/desktop/sign-in", { pair: keys.publicKeySpkiB64, platform });
    if (!answer) return controller.getStatus();
    const deps = { hubOrigin: ONE_SITE, fetchFn: net.fetch as typeof fetch };
    const grant = await exchangePairApproval(deps, answer, apiKey);
    // Only the unlocked owner on the phone can approve this computer for inference.
    const until = Date.now() + 180_000;
    try {
      for (;;) {
        answer.signal.throwIfAborted();
        try {
          const input = await enrollAndPairDevice(deps, { ...grant, platform, existingKeyPair: keys });
          answer.signal.throwIfAborted();
          settings.update({ enabled: true });
          return await controller.pair({ ...input, signIn: grant.signIn });
        } catch (error) {
          if (!(error instanceof RelayEnrollmentError) || error.code !== "PUPPY_OWNER_APPROVAL_REQUIRED")
            throw error;
          if (Date.now() >= until) throw new Error("Puppy access was not approved in time.");
          await delay(5_000, undefined, { signal: answer.signal });
        }
      }
    } catch (error) {
      // Otherwise every failed try leaves another computer in Trusted devices.
      if (!pairing.load()) await deleteTrustedDevice(deps, grant);
      throw error;
    }
  });
  desktop.answer("relay:unpair", () => {
    question.cancel();
    return controller.unpair();
  });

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
