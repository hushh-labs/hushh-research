// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app } from "electron";

import type { DesktopLocalPrincipalState } from "../../../../lib/desktop/runtime";
import type { Desktop } from "../desktop";
import { ProfileFile } from "./profile-file";

let file: ProfileFile | undefined;
const profile = () => (file ??= new ProfileFile(app.getPath("userData")));

/** For the parts that keep data for the local profile, such as the vault. */
export const getLocalProfileId = () => profile().id();

const state = (localProfileId: string | null, vaultUnlocked: boolean): DesktopLocalPrincipalState => ({
  mode: "local_only",
  localProfileId,
  vaultUnlocked,
  cloudPlacement: "unknown",
});

export function addProfile(desktop: Desktop, vault: { unlocked: boolean }) {
  desktop.answer("profile:state", async () => state(await profile().id(), vault.unlocked));
  desktop.answer("profile:start", async () => state(await profile().start(), vault.unlocked));
}
