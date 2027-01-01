// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from "node:module";

const NOT_ASKED = 0;
const ALLOWED = [3, 4];
/** After this the page hears no. A later yes in the Mac's own question counts the next time. */
const ANSWER_WITHIN = 60_000;

export interface MacLocation {
  status(): number;
  request(): void;
}
let mac: MacLocation | undefined;

/**
 * On a Mac, Chromium reads the location but never asks the system for it, and then waits forever.
 * So the app asks. Windows needs nothing.
 */
export async function allowedByMac(): Promise<boolean> {
  if (process.platform !== "darwin") return true;
  try {
    return await waitForAnswer((mac ??= coreLocation()));
  } catch (error) {
    console.error("location:", error);
    return false;
  }
}

/** Undefined while the Mac has not asked yet. */
export function macAnswer(): boolean | undefined {
  if (process.platform !== "darwin") return true;
  try {
    const status = (mac ??= coreLocation()).status();
    return status === NOT_ASKED ? undefined : ALLOWED.includes(status);
  } catch {
    return false;
  }
}

export async function waitForAnswer(system: MacLocation, step = 250, limit = ANSWER_WITHIN) {
  if (system.status() === NOT_ASKED) system.request();
  const end = Date.now() + limit;
  while (system.status() === NOT_ASKED && Date.now() < end)
    await new Promise((resolve) => setTimeout(resolve, step));
  return ALLOWED.includes(system.status());
}

/** CoreLocation only answers on the main thread, which is this one. */
function coreLocation(): MacLocation {
  const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
  const objc = koffi.load("/usr/lib/libobjc.A.dylib");
  koffi.load("/System/Library/Frameworks/CoreLocation.framework/CoreLocation");
  const getClass = objc.func("void *objc_getClass(const char *name)");
  const selector = objc.func("void *sel_registerName(const char *name)");
  const send = objc.func("objc_msgSend", "void *", ["void *", "void *"]);
  const sendForInt = objc.func("objc_msgSend", "int", ["void *", "void *"]);
  const manager = send(send(getClass("CLLocationManager"), selector("alloc")), selector("init"));
  return {
    status: () => sendForInt(manager, selector("authorizationStatus")),
    request: () => void send(manager, selector("requestWhenInUseAuthorization")),
  };
}
