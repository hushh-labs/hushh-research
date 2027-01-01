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

/** How far from the asked place the window opened. */
let shift = { x: 0, y: 0 };

/** Some Linux desktops leave room for their own frame, which would move the window at every start. */
export function measureShift(window: BrowserWindow, { x, y }: Partial<Place>) {
  if (process.platform !== "linux" || x === undefined || y === undefined) return;
  window.webContents.once("did-finish-load", () => {
    const opened = window.getNormalBounds();
    shift = { x: opened.x - x, y: opened.y - y };
  });
}

export function rememberPlace(window: BrowserWindow) {
  const { x, y, ...size } = window.getNormalBounds();
  const place: Place = { x: x - shift.x, y: y - shift.y, ...size, maximized: window.isMaximized() };
  fs.writeFileSync(file(), JSON.stringify(place));
}
