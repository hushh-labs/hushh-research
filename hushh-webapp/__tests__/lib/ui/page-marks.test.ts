// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PAGE_MARKS, PAGE_MARKS_SCRIPT } from "@/lib/ui/page-marks";

const marksOn = (element: Element) => element.getAttributeNames().filter((name) => name.startsWith("data-mark-"))
  .map((name) => name.slice("data-mark-".length)).sort();
const marks = () => marksOn(document.documentElement);
const settle = () => Promise.resolve();

afterEach(() => { document.body.innerHTML = ""; });

describe("page marks", () => {
  // Guards the screen's look: chrome is styled from these marks before each paint.
  it("follows screens, hidden tabs and open panes as the page changes", async () => {
    document.body.innerHTML = '<div data-calendar-presentation></div>';
    new Function(PAGE_MARKS_SCRIPT)();
    expect(marks()).toEqual(["calendar"]);
    expect(marksOn(document.body)).toEqual(["calendar"]);

    const shell = document.createElement("div");
    shell.dataset.appInlineMeasure = "bottom-chrome";
    shell.dataset.appChatActive = "true";
    shell.innerHTML = '<header class="agent-chat-header" data-agent-header-layout="portrait"></header>';
    document.body.append(shell);
    await settle();
    expect(marks()).toEqual(["calendar", "chat-active", "chat-dock", "chat-portrait"]);
    expect(marksOn(document.body)).toEqual(["calendar"]);
    shell.remove();

    document.body.insertAdjacentHTML("beforeend",
      '<div data-retained-tab-pane><main data-feed-page data-profile-type-scale="page"></main></div><aside class="profile-pane-sheet" data-state="closed"><i class="profile-home-screen"></i></aside>');
    await settle();
    expect(marks()).toEqual(["calendar", "feed", "profile-type", "profile-type-page"]);
    expect(marksOn(document.body)).toEqual(["calendar", "profile-type"]);

    document.querySelector("[data-retained-tab-pane]")!.setAttribute("hidden", "");
    document.querySelector(".profile-pane-sheet")!.setAttribute("data-state", "open");
    await settle();
    expect(marks()).toEqual(["calendar", "profile-pane-open", "profile-type"]);
    expect(marksOn(document.body)).toEqual(["calendar", "profile-pane-open", "profile-type"]);

    document.querySelector("[data-retained-tab-pane]")!.remove();
    document.querySelector(".profile-pane-sheet")!.remove();
    await settle();
    expect(marks()).toEqual(["calendar"]);
  });

  // Guards speed: a button that changes its test name made the phone search every element, 7 ms on Send.
  it("searches the page only for a change that can move a mark", async () => {
    document.body.innerHTML = '<div data-messages-dock><b></b></div><button data-testid="send" data-state="closed"></button>';
    new Function(PAGE_MARKS_SCRIPT)();
    await settle();
    const search = vi.spyOn(document, "querySelectorAll");
    const button = document.querySelector("button")!;
    button.setAttribute("data-testid", "stop");
    button.setAttribute("data-state", "open");
    await settle();
    expect(search).not.toHaveBeenCalled();
    document.querySelector("b")!.setAttribute("data-command-active", "true");
    await settle();
    expect(marks()).toEqual(["messages-command"]);
    document.querySelector("div")!.removeAttribute("data-messages-dock");
    await settle();
    expect(marks()).toEqual([]);
    search.mockRestore();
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

  // Guards tab switches: the browser re-checks whatever matches the last part of a rule.
  it("ends every rule for a tab in a name only its own element carries", () => {
    const files = execFileSync("git", ["ls-files", "app/*.css", "components/*.css", "packages/*.css"], { encoding: "utf8" });
    const broad = files.trim().split("\n").flatMap((file) =>
      [...readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
        .matchAll(/[^{}]*data-mark-(?:connect|connect-type|feed|chat-active|chat-dock)\][^{}]*(?=\{)/g)]
        .flatMap((match) => match[0].split(/,(?![^()]*\))/))
        .map((one) => one.trim().split(/[\s>~+]+/).at(-1)!)
        .filter((last) => /^(div|span|svg|button|a|p|section|input|\*)(?![\w-]|\[data-(?!slot|testid))/.test(last) ||
          /^\[data-(slot|testid)/.test(last)));
    expect(broad).toEqual([]);
  });

  it("has a mark for every name the styles use", () => {
    const used = execFileSync("grep", ["-rhoE", "data-mark-[a-z-]+", "app", "components", "packages", "--include=*.css"], { encoding: "utf8" });
    const names = new Set([...used.matchAll(/data-mark-([a-z-]+)/g)].map((match) => match[1]));
    expect([...names].sort()).toEqual(Object.keys(PAGE_MARKS).sort());
  });
});
