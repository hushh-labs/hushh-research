// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

export interface Run {
  /** Results, logs and pictures of failures. */
  folder: string;
  /** What a new person has: nothing but a model. Removed after the run. */
  profile: string;
  /** How to start the app. */
  command: string;
  args: string[];
  /** The real model, or null with the scripted one. */
  model: string | null;
  about: Record<string, string | number | boolean>;
}

if (!process.env.ONE_E2E) throw new Error("Start these tests with `npm run e2e` in hushh-webapp/desktop.");

/** Made by run.mjs. */
export const run = JSON.parse(process.env.ONE_E2E) as Run;
