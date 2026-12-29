import { afterEach, expect, it } from "vitest";

import { clearKeptTopBars, keepTopBar, showKeptTopBar } from "@/lib/navigation/top-bar-travel";

afterEach(() => { clearKeptTopBars(); document.body.replaceChildren(); });

it("puts a kept title bar in its slot, so the tabs stay the last page content", () => {
  document.body.innerHTML = `<div id="shell"><div data-app-top-bar><h1 id="title">Feed</h1></div><main></main><div data-top-bar-travel></div></div>`;
  const shell = document.getElementById("shell")!;
  keepTopBar("/one/feed");
  const before = [...shell.children];
  const copy = showKeptTopBar("/one/feed")!;
  expect(copy.parentElement).toBe(shell.lastElementChild);
  expect([...shell.children]).toEqual(before);
  expect(copy.textContent).toBe("Feed");
  const layer = document.body.appendChild(document.createElement("div"));
  expect(showKeptTopBar("/one/feed", layer)!.parentElement).toBe(layer);
});
