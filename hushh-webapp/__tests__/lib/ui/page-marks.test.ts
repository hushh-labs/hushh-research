// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { PAGE_MARKS, PAGE_MARKS_SCRIPT } from "@/lib/ui/page-marks";

const marks = () => (document.documentElement.getAttribute("data-page-marks") ?? "").split(" ").filter(Boolean);
const settle = () => Promise.resolve();

afterEach(() => { document.body.innerHTML = ""; });

describe("page marks", () => {
  // Guards the screen's look: chrome is styled from these marks before each paint.
  it("follows screens, hidden tabs and open panes as the page changes", async () => {
    document.body.innerHTML = '<div data-app-top-bar></div>';
    new Function(PAGE_MARKS_SCRIPT)();
    expect(marks()).toEqual(["top-bar"]);
    expect(document.body.getAttribute("data-page-marks")).toBe("top-bar");

    document.body.insertAdjacentHTML("beforeend",
      '<div data-retained-tab-pane><main data-feed-page></main></div><aside class="profile-pane-sheet" data-state="closed"><i class="profile-home-screen"></i></aside>');
    await settle();
    expect(marks()).toEqual(["feed", "top-bar"]);

    document.querySelector("[data-retained-tab-pane]")!.setAttribute("hidden", "");
    document.querySelector(".profile-pane-sheet")!.setAttribute("data-state", "open");
    await settle();
    expect(marks()).toEqual(["profile-pane-open", "top-bar"]);

    document.querySelector(".profile-pane-sheet")!.remove();
    await settle();
    expect(marks()).toEqual(["top-bar"]);
  });

  // Guards speed: one page-wide :has() makes every change re-check the whole document.
  it("keeps styles from asking the whole page what it contains", () => {
    const files = execFileSync("git", ["ls-files", "app/*.css", "components/*.css", "packages/*.css"], { encoding: "utf8" });
    const wide = /(^|[\s,(])(html|body|:root|:global\((?:html|body)\)|\[data-app-shell-root[^\]]*\])[^\s,{>]*:has\(/m;
    const found = files.trim().split("\n").filter((file) => wide.test(readFileSync(file, "utf8")));
    expect(found).toEqual([]);
  });

  it("names the element that changes when a group contains something", () => {
    const files = execFileSync("git", ["ls-files", "app/*.tsx", "components/*.tsx", "packages/*.tsx"], { encoding: "utf8" })
      .trim().split("\n").filter((file) => !file.includes("__tests__"));
    const helper = /(group|peer)-(has|first|last|only|odd|even)(-|\/|:)/;
    expect(files.filter((file) => helper.test(readFileSync(file, "utf8")))).toEqual([]);
    // Keyed on the class attribute, one such rule makes every class change count.
    const styles = execFileSync("git", ["ls-files", "app/*.css", "components/*.css", "packages/*.css"], { encoding: "utf8" });
    expect(styles.trim().split("\n").filter((file) => /^[^/*]*\[class~=/m.test(readFileSync(file, "utf8")))).toEqual([]);
  });

  it("has a mark for every name the styles use", () => {
    const used = execFileSync("grep", ["-rhoE", 'data-page-marks~="[a-z-]+"', "app", "components", "packages", "--include=*.css"], { encoding: "utf8" });
    const names = new Set([...used.matchAll(/~="([a-z-]+)"/g)].map((match) => match[1]));
    expect([...names].sort()).toEqual(Object.keys(PAGE_MARKS).sort());
  });
});
