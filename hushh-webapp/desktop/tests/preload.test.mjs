// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";

let bridge;
globalThis.fakeElectron = {
  contextBridge: { exposeInMainWorld: (_name, value) => void (bridge = value) },
  ipcRenderer: {},
};
const { load } = await import("./load.mjs");
// The build tool starts for the real computer, before a test pretends to be another one.
await load("../preload/one.ts");

const real = { platform: process.platform, arch: process.arch };
const pretend = (details) => {
  for (const [name, value] of Object.entries(details)) Object.defineProperty(process, name, { value });
};

for (const [platform, arch, offered] of [
  ["darwin", "x64", false],
  ["darwin", "arm64", true],
  ["win32", "x64", true],
  ["linux", "x64", true],
])
  test(`models are ${offered ? "offered" : "left out"} on ${platform} ${arch}`, async () => {
    pretend({ platform, arch });
    try {
      await load("../preload/one.ts");
    } finally {
      pretend(real);
    }
    assert.equal("models" in bridge, offered);
    assert.ok(bridge.platform && bridge.agent && bridge.account);
  });
