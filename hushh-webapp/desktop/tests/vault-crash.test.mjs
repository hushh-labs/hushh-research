// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const agents = [];
const folder = mkdtempSync(path.join(tmpdir(), "one-crash-"));
globalThis.fakeElectron = {
  app: Object.assign(new EventEmitter(), { getPath: () => folder, getAppPath: () => folder }),
  powerMonitor: new EventEmitter(),
  utilityProcess: {
    fork() {
      const agent = Object.assign(new EventEmitter(), {
        postMessage: ({ id, name }) => name && queueMicrotask(() => agent.emit("message", { id, value: null })),
        kill: () => queueMicrotask(() => agent.emit("exit", 0)),
      });
      agents.push(agent);
      return agent;
    },
  },
};
const { load } = await import("./load.mjs");

test("the model server is released once when the vault locks, and also when its process crashes", async (t) => {
  t.after(() => rmSync(folder, { recursive: true }));
  const { addAgent } = await load("agent/index.ts");
  const calls = {};
  let released = 0;
  const release = Promise.withResolvers();
  addAgent(
    { answer: (name, fn) => (calls[name] = fn), tell() {}, onQuit() {}, window: { webContents: new EventEmitter() } },
    { engineFor: () => ({}), cancelOwner() {}, releaseForVaultLock: async () => { released += 1; if (released === 2) await release.promise; } },
    {},
  );
  await calls["vault:status"]();
  await calls["vault:lock"]();
  assert.equal(released, 1);

  await calls["vault:status"]();
  agents[1].emit("exit", 9);
  assert.equal(released, 2);
  const next = calls["vault:status"]();
  await new Promise(setImmediate);
  assert.equal(agents.length, 2, "the next vault waits until the last one's model context is gone");
  release.resolve();
  await next;
  assert.equal(agents.length, 3);
});
