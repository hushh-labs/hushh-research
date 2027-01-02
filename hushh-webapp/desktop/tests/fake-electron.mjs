// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Stands in for Electron in unit tests. A test sets `globalThis.fakeElectron` before it loads a part. */
export const { app, net, shell, dialog, powerMonitor, utilityProcess, BrowserWindow, Notification } = globalThis.fakeElectron ?? {};
