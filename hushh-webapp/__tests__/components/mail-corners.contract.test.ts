/**
 * Every corner in Mail comes from the three values in mail-workspace.module.css, so the owner can change them
 * in one place. A circle is written as 50%.
 */
import { globSync, readFileSync } from "node:fs";

import { expect, it } from "vitest";

/** The segmented tabs' own corners: this toggle is drawn like them. */
const ALLOWED: Record<string, string[]> = { "mail-view-toggle.module.css": ["10px", "8px"] };

const FROM_MAIL = /^(var\(--mail-radius(-inner|-button)?(, (var\(--app-radius-pill\)|9999px))?\)|50%|0|inherit)( !important)?$/;

const hardCoded = (css: string) =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/border(?:-[a-z]+){0,2}-radius:\s*([^;}]+)/g)]
    .map(([, value]) => value!.trim()).filter((value) => !FROM_MAIL.test(value));

const files = globSync("components/gmail/**/*.css").filter((path) => !path.includes("/receipts/")).map((path) => ({ name: path.replace("components/gmail/", ""), css: readFileSync(path, "utf8") }));

it("finds a hard-coded corner and leaves the shared ones alone", () => {
  expect(hardCoded(".a { border-radius: 14px } .b { border-start-end-radius: var(--mail-radius, 9px); }")).toEqual(["14px", "var(--mail-radius, 9px)"]);
  expect(hardCoded(".a { border-radius: var(--mail-radius-inner); } .b { border-radius: 50%; } /* border-radius: 3px */")).toEqual([]);
});

it.each(files)("$name takes its corners from Mail", ({ name, css }) => {
  expect(hardCoded(css).filter((value) => !ALLOWED[name]?.includes(value))).toEqual([]);
});

// A dialog is drawn outside the Mail page, so without this class its corners have no value and turn square.
it("gives every Mail dialog the corners of Mail", () => {
  const dialogs = globSync("components/gmail/**/*.tsx").flatMap((path) =>
    [...readFileSync(path, "utf8").matchAll(/surfaceClassName=\{[^\n]*|const surface = `[^\n]*/g)].map(([line]) => `${path}: ${line}`));
  expect(dialogs.length).toBeGreaterThan(8);
  expect(dialogs.filter((line) => !/mailStyles\.typography|=\{surface\}/.test(line))).toEqual([]);
});
