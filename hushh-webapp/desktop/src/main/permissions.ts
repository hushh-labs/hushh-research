// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, dialog, systemPreferences } from "electron";
import type { MediaAccessPermissionRequest, Session } from "electron";
import path from "node:path";

import { Consent } from "./consent";
import type { Desktop } from "./desktop";
import { allowedByMac } from "./location/mac-location";
import { isAllowedWindowNavigation } from "./security-policy.mjs";

const ALWAYS = new Set(["clipboard-sanitized-write", "fullscreen"]);

interface Asked {
  /** The words of the question. */
  to: string;
  /** What the system itself must allow. */
  system?: () => Promise<boolean>;
  /** Asked again after a no, because only a button for it gets here. */
  again?: boolean;
}

const macMedia = (kind: "microphone" | "camera") => async () =>
  process.platform !== "darwin" || systemPreferences.askForMediaAccess(kind);

/** What a page has to ask for. */
const ASKED: Record<string, Asked> = {
  microphone: { to: "use the microphone", system: macMedia("microphone"), again: true },
  camera: { to: "use the camera", system: macMedia("camera"), again: true },
  geolocation: { to: "see where you are", system: allowedByMac },
};

/** Chromium has one name for the microphone and the camera. */
const MEDIA = { audio: "microphone", video: "camera" } as const;

export type Permissions = Pick<Consent, "answer" | "askAgain">;

/** Only One's own top page can get a permission, and the person decides about each one in ASKED. */
export function limitPermissions(desktop: Desktop, session: Session): Permissions {
  const consent = new Consent(path.join(app.getPath("userData"), "permissions.json"), (what) =>
    askPerson(desktop, ASKED[what]!.to),
  );

  // True means the page may ask, so the question itself comes from the request below.
  session.setPermissionCheckHandler((_contents, permission, origin, { isMainFrame }) => {
    if (ALWAYS.has(permission)) return true;
    if (isMainFrame === false || !isAllowedWindowNavigation(origin)) return false;
    if (permission === "media") return true;
    return Object.hasOwn(ASKED, permission) && consent.answer(permission) !== false;
  });
  session.setPermissionRequestHandler(async (_contents, permission, answer, details) => {
    if (ALWAYS.has(permission)) return answer(true);
    if (!details.isMainFrame || !isAllowedWindowNavigation(details.requestingUrl))
      return answer(false);
    const { mediaTypes = [] } = details as MediaAccessPermissionRequest;
    const wanted = permission === "media" ? mediaTypes.map((type) => MEDIA[type]) : [permission];
    if (!wanted.length) return answer(false);
    for (const what of wanted) {
      if (!Object.hasOwn(ASKED, what)) return answer(false);
      const { system, again } = ASKED[what]!;
      const refused = again && consent.answer(what) === false;
      if (!(await (refused ? consent.askAgain(what) : consent.allows(what)))) return answer(false);
      if (system && !(await system())) return answer(false);
    }
    answer(true);
  });
  return consent;
}

async function askPerson({ window }: Desktop, to: string) {
  if (!window || window.isDestroyed()) return false;
  const { response } = await dialog.showMessageBox(window, {
    type: "question",
    message: `Allow One to ${to}?`,
    buttons: ["Allow", "Don’t allow"],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}
