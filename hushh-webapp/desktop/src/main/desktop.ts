// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { ipcMain } from "electron";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";

import type { DesktopCalls, DesktopEvents } from "../../../lib/desktop/calls";
import { validateIpcSender } from "./security-policy.mjs";

type Unchecked<Args extends unknown[]> = { [Arg in keyof Args]: unknown };
type Answer<Name extends keyof DesktopCalls> = (
  ...args: Unchecked<Parameters<DesktopCalls[Name]>>
) => ReturnType<DesktopCalls[Name]> | Promise<Awaited<ReturnType<DesktopCalls[Name]>>>;

/** The running app. Every part gets this one object and plugs in through it. */
export class Desktop {
  window: BrowserWindow | null = null;
  private readonly quitHooks: (() => void | Promise<void>)[] = [];
  private quitting: Promise<void> | null = null;

  /** Answers a call, only ever from One's own top page. Check the arguments: a page can send anything. */
  answer<Name extends keyof DesktopCalls>(name: Name, answer: Answer<Name>) {
    ipcMain.handle(name, (event, ...args) => {
      const { allowed, code } = validateIpcSender(this.senderOf(event));
      if (!allowed) throw new Error(code);
      return answer(...(args as Unchecked<Parameters<DesktopCalls[Name]>>));
    });
  }

  tell<Name extends keyof DesktopEvents>(name: Name, message: DesktopEvents[Name]) {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.send(name, message);
  }

  show() {
    const { window } = this;
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  /** Stop what you started, such as a server, before the app ends. */
  onQuit(hook: () => void | Promise<void>) {
    this.quitHooks.push(hook);
  }
  quit() {
    void this.quitAsync();
  }
  quitAsync(timeoutMs = 3_500): Promise<void> {
    this.quitting ??= Promise.race([
      Promise.allSettled(this.quitHooks.map((hook) => Promise.resolve().then(hook))).then(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
    return this.quitting;
  }

  private senderOf({ sender, senderFrame }: IpcMainInvokeEvent) {
    return {
      senderUrl: senderFrame?.url,
      isMainFrame: senderFrame !== null && senderFrame === sender.mainFrame,
      ownerMatches: sender === this.window?.webContents,
    };
  }
}
