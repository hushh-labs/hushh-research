import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

// The dissolve rules and their theme tokens are plain CSS. No utility classes
// or provider boot are needed to measure the four production pseudo-elements.
const css = readFileSync("app/globals.css", "utf8").replace(/^@import .*;/gm, "");

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"]) {
    test(`bottom ambient mask mirrors header and composer at ${width} ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.setContent(`<!doctype html><html class="${theme}"><head><style>${css}</style>
        <style>
          body { margin: 0; --infinity-shell-top-edge: 1; }
          .ambient-chrome-mask, header, form { position: fixed !important; inset-inline: 0; }
          #top, header { top: 0; }
          #dock, form { bottom: 0; }
        </style></head><body style="--infinity-shell-bottom-edge: 1">
          <div id="top" class="ambient-chrome-mask ambient-chrome-mask--top"
            style="--top-shell-mask-solid-height:112px;--top-chrome-collapse-px:0px"></div>
          <div data-app-bottom-shell>
            <div id="dock" class="ambient-chrome-mask ambient-chrome-mask--bottom"
              style="--app-bottom-shell-height:112px"></div>
          </div>
          <section data-one-chat-split-section="true"
            style="--one-chat-top-bar-height:68px;--agent-chat-header-safe-top:0px;
              --agent-chat-composer-bottom:16px;--agent-chat-composer-stack-height:52px">
            <header class="agent-chat-header"></header>
            <form data-agent-chat-composer-form="embedded"></form>
          </section>
        </body></html>`);

      const pairs = await page.evaluate(() => {
        function edge(selector: string, pseudo: string) {
          const style = getComputedStyle(document.querySelector(selector)!, pseudo);
          return {
            gradient: style.backgroundImage,
            height: parseFloat(style.height),
            width: parseFloat(style.width),
            opacity: style.opacity,
            bottom: style.bottom,
            pointer: style.pointerEvents,
            filter: style.backdropFilter || style.getPropertyValue("-webkit-backdrop-filter"),
          };
        }
        return [
          { top: edge("#top", "::after"), bottom: edge("#dock", "::after"), chrome: 112 },
          { top: edge("header", "::before"), bottom: edge("form", "::before"), chrome: 68 },
        ];
      });
      for (const { top, bottom, chrome } of pairs) {
        // One gradient in the page color, mirrored between the two edges.
        expect(top.gradient.match(/linear-gradient\(/g)).toHaveLength(1);
        expect(bottom.gradient).toBe(top.gradient.replace(/linear-gradient\((?:to bottom, )?/, "linear-gradient(to top, "));
        expect(top.gradient).not.toMatch(/rgba?\(0, 0, 0/);
        expect(bottom.height).toBeCloseTo(chrome + 40, 1);
        expect(bottom.height).toBe(top.height);
        expect(bottom).toMatchObject({ bottom: "0px", width, opacity: "1", pointer: "none", filter: "none" });
      }
      // The bottom dissolve closes down with scroll-hide progress and resets when the keyboard opens on chat docks.
      await page.evaluate(() => {
        document.body.style.setProperty("--bottom-chrome-progress", "1");
        document.body.style.setProperty("--bottom-nav-travel", "60px");
      });
      await expect
        .poll(() => page.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector("#dock")!, "::after").transform).d))
        .toBeCloseTo((152 - 60) / 152, 3);
      await page.evaluate(() => {
        document.documentElement.classList.add("kb-open");
        document.querySelector("[data-app-bottom-shell]")!.setAttribute("data-agent-dock-chat", "true");
      });
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.querySelector("#dock")!, "::after").transform))
        .toBe("none");
      await page.evaluate(() => {
        document.documentElement.classList.remove("kb-open");
        document.querySelector("[data-app-bottom-shell]")!.removeAttribute("data-agent-dock-chat");
        document.body.style.removeProperty("--bottom-chrome-progress");
        document.body.style.removeProperty("--bottom-nav-travel");
      });
      const opacities = () => page.evaluate(() => [
        getComputedStyle(document.querySelector("#dock")!, "::after").opacity,
        getComputedStyle(document.querySelector("form")!, "::before").opacity,
      ]);
      await page.evaluate(() => document.body.style.setProperty("--infinity-shell-bottom-edge", "0"));
      await expect.poll(opacities).toEqual(["0", "0"]);
      await page.evaluate(() => document.body.style.removeProperty("--infinity-shell-bottom-edge"));
      await expect.poll(opacities).toEqual(["1", "0"]);
    });
  }
}
