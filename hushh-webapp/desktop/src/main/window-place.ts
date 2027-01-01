// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, screen } from "electron";
import type { BrowserWindow, Rectangle } from "electron";
import fs from "node:fs";
import path from "node:path";

type Place = Rectangle & { maximized: boolean };

const file = () => path.join(app.getPath("userData"), "window.json");
const overlaps = (a: Rectangle, b: Rectangle) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Where the window was last time, unless that screen is gone. */
export function lastPlace(): Partial<Place> {
  try {
    const { x, y, width, height, maximized } = JSON.parse(fs.readFileSync(file(), "utf8"));
    const place = { x, y, width, height, maximized: maximized === true };
    const valid = [x, y, width, height].every(Number.isInteger);
    const onScreen = screen.getAllDisplays().some(({ workArea }) => overlaps(workArea, place));
    return valid && onScreen ? place : {};
  } catch {
    return {};
  }
}

export function rememberPlace(window: BrowserWindow) {
  const place: Place = { ...window.getNormalBounds(), maximized: window.isMaximized() };
  fs.writeFileSync(file(), JSON.stringify(place));
}
