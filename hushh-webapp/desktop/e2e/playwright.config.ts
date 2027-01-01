// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { defineConfig } from "@playwright/test";
import path from "node:path";

import { run } from "./harness/run";

/** One worker and one open app for the whole run. The first start and the restart need the ends. */
export default defineConfig({
  testDir: "areas",
  outputDir: path.join(run.folder, "failures"),
  workers: 1,
  timeout: run.model ? 600_000 : 30_000,
  expect: { timeout: run.model ? 120_000 : 10_000 }, // A real model can think for a minute.
  globalSetup: "./harness/open.ts",
  globalTeardown: "./harness/close.ts",
  reporter: [["list"], ["./harness/report.ts"]],
  projects: [
    { name: "first", testMatch: "first-start.spec.ts" },
    { name: "middle", testIgnore: /(first-start|restart)\.spec\.ts/ },
    { name: "last", testMatch: "restart.spec.ts" },
  ],
});
