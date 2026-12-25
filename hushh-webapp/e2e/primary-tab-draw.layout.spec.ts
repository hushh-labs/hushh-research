import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import ts from "typescript";

// Exercise Morphy's actual sampler against browser hit stacks. Transparent
// panes fall back to the shell, painted bands take priority over the shell.
const sampler = ts.transpileModule(
  readFileSync("packages/morphy/src/ui/ambient-chrome.ts", "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
).outputText;

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"]) {
    test(`primary tab draw chrome at ${width}px ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      const shell = theme === "light" ? "rgb(244, 245, 247)" : "rgb(18, 20, 22)";
      const band = theme === "light" ? "rgb(31, 34, 40)" : "rgb(240, 242, 246)";
      await page.setContent(`<style>
        body { margin: 0 }
        main { height: 100vh; background: ${shell} }
        section { height: 120px; background: ${band} }
        aside { position: fixed; width: 100%; height: 80px; pointer-events: none }
        aside:first-of-type { top: 0 }
        aside:last-of-type { bottom: 0 }
      </style>
      <main data-retained-tab-pane><section hidden></section></main>
      <aside data-ambient-chrome-mask="top"></aside>
      <aside data-ambient-chrome-mask="bottom"></aside>`);
      await page.addScriptTag({ content: `var exports = {};\n${sampler}` });
      const samples = await page.evaluate(() => {
        const engine = (window as unknown as {
          exports: typeof import("../packages/morphy/src/ui/ambient-chrome");
        }).exports;
        const read = () => Array.from(document.querySelectorAll("aside"), node =>
          node.style.getPropertyValue(`--ambient-chrome-${node.dataset.ambientChromeMask}-bg`),
        );
        const hitTest = document.elementsFromPoint;
        let probes = 0;
        document.elementsFromPoint = (x, y) => {
          probes++;
          return hitTest.call(document, x, y);
        };
        const stop = engine.createAmbientChromeEngine();
        try {
          const initial = read();
          document.querySelector("section")!.hidden = false;
          engine.flushAmbientChromeSampleSync();
          const painted = read();
          document.querySelector("section")!.hidden = true;
          engine.flushAmbientChromeSampleSync();
          const restored = read();
          // A transparent pane has no paint to short circuit the search.
          document.querySelector("main")!.style.background = "transparent";
          probes = 0;
          engine.flushAmbientChromeSampleSync();
          document.querySelector("main")!.style.removeProperty("background");
          return { initial, painted, restored, probes };
        } finally {
          document.elementsFromPoint = hitTest;
          stop();
        }
      });
      expect(samples.probes).toBe(45);
      expect(samples).toMatchObject({ initial: [shell, shell], painted: [band, shell], restored: [shell, shell] });
      await page.locator("section").evaluate(node => { node.removeAttribute("hidden"); });
      await page.screenshot({ path: testInfo.outputPath("chrome.png") });
    });
  }
}
