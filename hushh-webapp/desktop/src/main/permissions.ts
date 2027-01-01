// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, dialog } from "electron";
import type { Session } from "electron";
import path from "node:path";

import { Consent } from "./consent";
import type { Desktop } from "./desktop";
import { allowedByMac } from "./location/mac-location";
import { isAllowedWindowNavigation } from "./security-policy.mjs";

const ALWAYS = new Set(["clipboard-sanitized-write", "fullscreen"]);

/** What a page has to ask for: the words of the question, and what the system itself must allow. */
const ASKED: Record<string, { to: string; system?: () => Promise<boolean> }> = {
  geolocation: { to: "see where you are", system: allowedByMac },
};

export type Permissions = Pick<Consent, "answer" | "askAgain">;

/** Only One's own top page can get a permission, and the person decides about each one in ASKED. */
export function limitPermissions(desktop: Desktop, session: Session): Permissions {
  const consent = new Consent(path.join(app.getPath("userData"), "permissions.json"), (what) =>
    askPerson(desktop, ASKED[what]!.to),
  );

  // True means the page may ask, so the question itself comes from the request below.
  session.setPermissionCheckHandler((_contents, permission, origin, { isMainFrame }) => {
    if (ALWAYS.has(permission)) return true;
    return (
      Object.hasOwn(ASKED, permission) &&
      isMainFrame !== false &&
      isAllowedWindowNavigation(origin) &&
      consent.answer(permission) !== false
    );
  });
  session.setPermissionRequestHandler(async (_contents, permission, answer, details) => {
    if (ALWAYS.has(permission)) return answer(true);
    if (!Object.hasOwn(ASKED, permission)) return answer(false);
    if (!details.isMainFrame || !isAllowedWindowNavigation(details.requestingUrl))
      return answer(false);
    const { system } = ASKED[permission]!;
    answer((await consent.allows(permission)) && (!system || (await system())));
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
