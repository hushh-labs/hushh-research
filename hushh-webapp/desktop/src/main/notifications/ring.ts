// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, BrowserWindow, ipcMain, screen } from "electron";
import path from "node:path";

import type { DesktopCall } from "../../../../lib/desktop/notifications";
import type { Desktop } from "../desktop";
import { buildHardenedWebPreferences } from "../security-policy.mjs";

const SIZE = { width: 340, height: 150 };
const FROM_EDGE = 16;

interface Call {
  callId: string;
  name: string;
  seconds: number;
}

/** A small window that rings over other apps, without taking the keyboard, while One is not in front. */
export class Ring {
  private call: Call | null = null;
  private box: BrowserWindow | null = null;
  private over?: NodeJS.Timeout;

  constructor(
    private readonly desktop: Desktop,
    private readonly icon: string,
    private readonly tellPage: (call: DesktopCall, keep?: boolean) => Promise<boolean>,
  ) {
    ipcMain.on("ring:choose", ({ sender }, choice) => {
      if (sender === this.box?.webContents && (choice === "answer" || choice === "decline"))
        this.choose(choice);
    });
  }

  /** Rings on once the person leaves One during a call's ringing. */
  watch(window: BrowserWindow) {
    window.on("blur", () => this.open());
  }

  async start(call: Call) {
    this.close();
    this.call = call;
    this.over = setTimeout(() => this.close(), call.seconds * 1000);
    // In front, One's own call dialog is enough, as long as the page says it is there.
    const inPage = this.tellPage({ type: "ringing", callId: call.callId });
    if (this.desktop.window?.isFocused() && (await inPage)) return;
    if (this.call === call) this.open();
  }

  end(callId: string) {
    if (this.call?.callId === callId) this.close();
  }

  close() {
    clearTimeout(this.over);
    this.call = null;
    const box = this.box;
    this.box = null;
    box?.destroy();
  }

  private choose(choice: "answer" | "decline") {
    if (!this.call) return;
    const { callId } = this.call;
    this.close();
    if (choice === "answer") this.desktop.show();
    void this.tellPage({ type: choice, callId }, true);
  }

  private open() {
    if (!this.call || this.box) return;
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const out = path.join(app.getAppPath(), "out");
    const box = new BrowserWindow({
      ...SIZE,
      x: workArea.x + workArea.width - SIZE.width - FROM_EDGE,
      y: workArea.y + FROM_EDGE,
      title: "Incoming call",
      icon: this.icon,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      type: process.platform === "darwin" ? "panel" : undefined,
      webPreferences: {
        ...buildHardenedWebPreferences(path.join(out, "ring.cjs")),
        backgroundThrottling: false,
        autoplayPolicy: "no-user-gesture-required",
      },
    });
    this.box = box;
    box.setAlwaysOnTop(true, "screen-saver");
    box.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    box.once("ready-to-show", () => {
      if (this.box === box) box.showInactive();
    });
    box.on("closed", () => {
      if (this.box === box) this.box = null;
    });
    void box.loadFile(path.join(out, "ring.html"), { query: { name: this.call.name } });
  }
}
