// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// Tailwind reads text-[var(--x)] as a color. A font size needs text-[length:var(--x)].
it("sets Messages font sizes with the length hint", () => {
  const folder = join(process.cwd(), "components/direct-messages");
  const wrong = readdirSync(folder).filter(name =>
    name.endsWith(".tsx") && readFileSync(join(folder, name), "utf8").includes("text-[var(--one-type"));
  expect(wrong).toEqual([]);
});
