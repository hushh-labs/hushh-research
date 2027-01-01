// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Memory and processor use of the app and of the model server, apart. */

import { setTimeout } from "node:timers/promises";

import { openedApp } from "../harness/app";
import { usage } from "../harness/processes";
import { run } from "../harness/run";
import { area, expect, test } from "../harness/test";

const SETTLE = 3_000;
const WATCHED = 5_000;

area("no", () => {
  test("an open chat that nobody uses costs little", async ({ one, metric }) => {
    await expect(one.composer).toBeVisible();
    await setTimeout(SETTLE);
    const { pid } = openedApp();
    const before = usage(pid);
    const started = Date.now();
    await setTimeout(WATCHED);
    const after = usage(pid);
    const seconds = (Date.now() - started) / 1_000;
    const cores = (after.app.processorSeconds - before.app.processorSeconds) / seconds;
    metric("App at rest: one processor core", 100 * cores, "%");
    metric("App at rest: memory", after.app.memoryBytes / 2 ** 20, "MB");
    if (run.model) metric("Model server at rest: memory", after.model.memoryBytes / 2 ** 20, "MB");
    expect(cores).toBeLessThan(0.5);
  });
});
