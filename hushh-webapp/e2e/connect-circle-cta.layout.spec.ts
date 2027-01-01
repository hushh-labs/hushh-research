import { expect, test } from "./helpers/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  awaitProductFont,
  productFontStyle,
  stripAppFontFaces,
} from "./fixtures/product-font";

// Relative, not "@/": the e2e tsconfig deliberately carries no path aliases.
import {
  CONNECT_SEARCH_CLEAR_BUTTON_CLASSNAME,
  CONNECT_SEARCH_ICON_CLASSNAME,
  CONNECT_SEARCH_INPUT_CLASSNAME,
  CONNECT_SEARCH_PLACEHOLDER,
  CONNECT_SEARCH_SHELL_CLASSNAME,
  CONNECT_SEARCH_SHELL_CLEARABLE_CLASSNAME,
  CONNECT_SEARCH_SHELL_PLAIN_CLASSNAME,
  CONNECT_SEARCH_VIEWPORT_CLASSNAME,
} from "../app/connect/connect-search-layout";
import {
  CONNECT_CONNECTIONS_SUMMARY_CHEVRON_CLASSNAME,
  CONNECT_CONNECTIONS_SUMMARY_COUNT_CLASSNAME,
  CONNECT_CONNECTIONS_SUMMARY_TRAILING_CLASSNAME,
  CONNECT_DIRECTORY_MENU_CLASSNAME,
  CONNECT_WEB_DIRECTORY_POPOVER_CLASSNAME,
} from "../app/connect/connect-surface-layout";
import {
  CIRCLE_NAME_ACTION_CLASSNAME,
  CIRCLE_NAME_INPUT_CLASSNAME,
  CIRCLE_NAME_ROW_CLASSNAME,
  CIRCLE_NAME_ROW_HEIGHT_PX,
} from "../components/one-location/redesign/circles/circle-name-row-layout";
import { buttonVariants } from "../lib/ui/button-variants";
import { INPUT_CLASSNAME } from "../components/ui/input";
import { cn } from "../lib/utils";

/**
 * Three QA reports from one round of phone testing, measured in a real browser.
 *
 *   1. "Save CTA, not looking good" -- the Circle rename button.
 *   2. "remove neeche aa rha" -- the trailing control on a connection row
 *      dropping onto its own line.
 *   3. "text is long currently inside search bar" -- the Connect placeholder
 *      clipping to "Search people by nam" when the select action shared the
 *      same row.
 *
 * Every one of them is invisible to the JSDOM suite, which applies no CSS and
 * measures every element as 0x0. A `className.toContain(...)` assertion would
 * have passed on all three the entire time they were broken. So the sibling
 * JSDOM tests prove the components still render these class strings, and this
 * file proves what the strings do -- in the real Tailwind cascade, at the real
 * type, across the phone widths the product ships on.
 *
 * Both routes are behind sign-in, so reaching them would need a reviewer
 * fixture and a live backend. Instead this renders the real class strings,
 * imported from the modules the screens themselves import, exactly as the
 * ready-panel and save-location-sheet contracts already do.
 *
 * Run with: npm run test:layout-contracts
 */

/** Every common iPhone width, plus one tablet reference. `sm:` is 640px, so
 *  everything below that is what actually ships to the App Store. */
const PHONE_WIDTHS = [320, 360, 375, 390, 430] as const;
const WIDTHS = [...PHONE_WIDTHS, 768] as const;

/** The app's horizontal page padding at phone widths, as a conservative floor.
 *  Assuming LESS room than the screen really has can only make these stricter. */
const PAGE_PADDING_PX = 16;

/** Tailwind `sm:`. Below it, `stackTrailingOnMobile` is in force. */
const SM_BREAKPOINT_PX = 640;

/**
 * The real stylesheet, compiled once per worker.
 *
 * Compile the app stylesheet so the input-size override and the shipped
 * typeface both reach the field. Browser defaults can also measure 16px.
 *
 * `@source` directives are stripped: they exist to widen the scanner across the
 * component tree for the real build, and here the candidate list is explicit.
 * Leaving them in would scan thousands of files for utilities already listed.
 */
async function buildStylesheet(candidates: string[]): Promise<string> {
  // Playwright runs from the webapp root (its config lives there).
  const webappRoot = process.cwd();
  const { compile } = (await import(
    path.join(webappRoot, "node_modules/tailwindcss/dist/lib.mjs")
  )) as {
    compile: (
      css: string,
      opts: unknown,
    ) => Promise<{ build: (c: string[]) => string }>;
  };

  const globals = fs
    .readFileSync(path.join(webappRoot, "app/globals.css"), "utf8")
    .replace(/^@source\s+[^;]+;\s*$/gm, "");

  const compiler = await compile(globals, {
    base: path.join(webappRoot, "app"),
    onDependency: () => {},
    loadStylesheet: async (id: string, base: string) => {
      const file =
        id === "tailwindcss"
          ? path.join(webappRoot, "node_modules/tailwindcss/index.css")
          : id === "tw-animate-css"
            ? path.join(
                webappRoot,
                "node_modules/tw-animate-css/dist/tw-animate.css",
              )
            : path.resolve(base, id);
      return {
        path: file,
        base: path.dirname(file),
        content: fs.readFileSync(file, "utf8"),
      };
    },
  });

  // The app's own @font-face rules cannot load over file:// and, sharing a
  // family name with the working one, stop it satisfying fonts.check.
  return stripAppFontFaces(compiler.build(candidates));
}

/**
 * Write a fixture directory and return its `file://` URL.
 *
 * The fixture inlines the shipped Google Sans Flex faces after removing
 * absolute app font URLs. Placeholder widths then use the product typeface.
 */
async function buildFixture(name: string, body: string, candidates: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  const css = await buildStylesheet(candidates);

  fs.writeFileSync(path.join(dir, "fixture.css"), css);
  fs.writeFileSync(
    path.join(dir, "fixture.html"),
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${productFontStyle()}</style>
<link rel="stylesheet" href="fixture.css"></head>
<body style="margin:0"><div style="padding:0 ${PAGE_PADDING_PX}px">${body}</div></body></html>`,
  );
  return `file://${path.join(dir, "fixture.html")}`;
}

/** Box geometry, as a human reads it off a screenshot. */
interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

/** The selector is passed as an argument, never captured: `page.evaluate`
 *  ships the function's source to the browser, where a closure variable from
 *  this file would arrive undefined. */
function boxOf(page: Page, selector: string): Promise<Box> {
  return page.evaluate((sel) => {
    const node = document.querySelector(sel);
    if (!node) throw new Error(`missing ${sel}`);
    const r = node.getBoundingClientRect();
    return {
      top: r.top,
      bottom: r.bottom,
      left: r.left,
      right: r.right,
      width: r.width,
      height: r.height,
    };
  }, selector);
}

/** `document.fonts.ready` resolves to a FontFaceSet, which cannot cross the
 *  bridge -- await it and return nothing. */
const fontsReady = (page: Page) =>
  page.evaluate(() => document.fonts.ready.then(() => undefined));

test("Circle heading actions fit beside their labels on phone and tablet widths", async ({ page }, testInfo) => {
  const root = process.cwd();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "connect-circle-headings-"));
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  await build({
    configFile: false, logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
    plugins: [{ name: "fixture-css-candidates", transform(source, id) {
      if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id)) {
        for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }])) candidates.add(candidate);
      }
    } }],
    resolve: { alias: { "@hushh/morphy": root + "/packages/morphy/src", "@": root } },
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
    build: { outDir, copyPublicDir: false, emptyOutDir: false, lib: {
      entry: path.join(root, "e2e/fixtures/circle-discovery.tsx"), name: "Fixture", formats: ["iife"], fileName: () => "fixture.js",
    } },
  });
  const script = fs.readFileSync(path.join(outDir, "fixture.js"), "utf8");
  const css = await buildStylesheet([...candidates]) + productFontStyle() + fs.readdirSync(outDir)
    .filter(name => name.endsWith(".css")).map(name => fs.readFileSync(path.join(outDir, name), "utf8")).join("\n");
  for (const width of [320, 360, 393, 402, 430, 768]) {
    await page.setViewportSize({ width, height: 852 });
    await page.setContent(`<html data-circle-heading-actions="true"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: script });
    await awaitProductFont(page);
    const buttons = page.locator('[data-testid="connect-circle-create"], [data-testid="connect-circle-join"]');
    await expect(buttons).toHaveCount(2);
    for (const button of await buttons.all()) {
      const geometry = await button.evaluate(element => {
        const heading = element.parentElement!.querySelector("h2")!;
        const label = heading.getBoundingClientRect();
        const action = element.getBoundingClientRect();
        return { height: action.height, left: action.left, right: action.right, labelRight: label.right,
          overflow: element.scrollWidth - element.clientWidth, font: getComputedStyle(element).fontFamily };
      });
      expect(geometry.height).toBeGreaterThanOrEqual(44);
      expect(geometry.labelRight).toBeLessThanOrEqual(geometry.left);
      expect(geometry.left).toBeGreaterThanOrEqual(0);
      expect(geometry.right).toBeLessThanOrEqual(width);
      expect(geometry.overflow).toBeLessThanOrEqual(1);
      expect(geometry.font).toContain("Google Sans Flex");
    }
    await page.getByTestId("connect-circle-create").click();
    await expect(page.getByRole("status")).toHaveText("Custom circle");
    await page.getByTestId("connect-circle-join").click();
    await expect(page.getByRole("status")).toHaveText("Join with code");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (width === 393) await page.locator("main").screenshot({ path: testInfo.outputPath("circle-heading-actions-393.png") });
  }
});

// ---------------------------------------------------------------------------
// 1. The Circle name field and the control beside it
// ---------------------------------------------------------------------------

/**
 * The class attribute the button really carries.
 *
 * Composed through the component's own `buttonVariants` and `cn`, not by
 * concatenating strings, because tailwind-merge is the entire subject here. It
 * is what decides that `h-11` erases `h-[50px]` while leaving `min-h-[50px]`
 * standing -- and a fixture that skipped it would be measuring a class list the
 * app never renders, in whatever order Tailwind happened to emit.
 */
const circleActionClass = (className: string, size: "sm" | "flow") =>
  cn(buttonVariants({ variant: "default", size, className }));

/** The Save button exactly as it shipped: the 50px size (now `flow`) under an
 *  `h-11` that could never reach its `min-h-[50px]`. */
const CIRCLE_ACTION_BEFORE = "h-11 shrink-0 rounded-xl px-4 font-semibold";

const CIRCLE_CANDIDATES = [
  ...circleActionClass(CIRCLE_NAME_ACTION_CLASSNAME, "sm").split(/\s+/),
  ...circleActionClass(CIRCLE_ACTION_BEFORE, "flow").split(/\s+/),
  ...CIRCLE_NAME_INPUT_CLASSNAME.split(/\s+/),
  ...CIRCLE_NAME_ROW_CLASSNAME.split(/\s+/),
];

function circleRowBody(
  state: "save" | "edit",
  className: string = CIRCLE_NAME_ACTION_CLASSNAME,
  size: "sm" | "flow" = "sm",
): string {
  const cls = circleActionClass(className, size);
  const action =
    state === "save"
      ? `<button data-testid="circle-name-action" class="${cls}">Save</button>`
      : `<button data-testid="circle-name-action" aria-label="Edit Circle name" class="${cls}">&#9998;</button>`;
  return `<div class="${CIRCLE_NAME_ROW_CLASSNAME}">
  <input data-testid="circle-name-input" class="${CIRCLE_NAME_INPUT_CLASSNAME}" value="Family" />
  ${action}
</div>`;
}

test.describe("Circle name row", () => {
  for (const width of WIDTHS) {
    test(`field and control are the same 44px box at ${width}px`, async ({
      page,
    }) => {
      const measured: Record<string, { input: Box; action: Box }> = {};

      for (const state of ["save", "edit"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(
          await buildFixture(
            "circle-name-row",
            circleRowBody(state),
            CIRCLE_CANDIDATES,
          ),
        );
        await fontsReady(page);

        measured[state] = {
          input: await boxOf(page, '[data-testid="circle-name-input"]'),
          action: await boxOf(page, '[data-testid="circle-name-action"]'),
        };
      }

      for (const state of ["save", "edit"] as const) {
        const { input, action } = measured[state];

        // The reported defect: Save took `Button`'s default size, whose
        // `min-h-[50px]` survives an `h-11` override, so it rendered 50px
        // against a 44px field and stood 3px proud on each edge.
        expect(
          Math.abs(action.height - CIRCLE_NAME_ROW_HEIGHT_PX),
          `${state}: control height`,
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(input.height - CIRCLE_NAME_ROW_HEIGHT_PX),
          `${state}: field height`,
        ).toBeLessThanOrEqual(0.5);

        // Same box, same line, flush on both edges.
        expect(
          Math.abs(action.top - input.top),
          `${state}: top`,
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(action.bottom - input.bottom),
          `${state}: bottom`,
        ).toBeLessThanOrEqual(0.5);

        // Nothing may push the page sideways.
        expect(action.right, `${state}: right edge`).toBeLessThanOrEqual(
          width - PAGE_PADDING_PX + 1,
        );
        expect(input.left, `${state}: left edge`).toBeGreaterThanOrEqual(
          PAGE_PADDING_PX - 1,
        );
      }

      // Typing the first character must not resize the field. Save is wider
      // than a pencil glyph, so before the shared width the input jumped by the
      // difference the moment the row became dirty, and back again on save.
      expect(
        Math.abs(measured.save.action.width - measured.edit.action.width),
        "control width is identical in both states",
      ).toBeLessThanOrEqual(0.5);
      expect(
        Math.abs(measured.save.input.width - measured.edit.input.width),
        "field width is identical in both states",
      ).toBeLessThanOrEqual(0.5);
    });
  }

  test("the version QA photographed really was 6px too tall", async ({
    page,
  }) => {
    // Mutation check. Without this, the assertions above could be passing on a
    // rule that was never capable of failing.
    //
    // `h-11` on `Button`'s 50px size (now `flow`) erases `h-[50px]` and leaves
    // `min-h-[50px]` untouched -- `h-` and `min-h-` are separate tailwind-merge
    // groups -- so the button resolved to a 50px minimum against a 44px field.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      await buildFixture(
        "circle-name-row-before",
        circleRowBody("save", CIRCLE_ACTION_BEFORE, "flow"),
        CIRCLE_CANDIDATES,
      ),
    );
    await fontsReady(page);

    const input = await boxOf(page, '[data-testid="circle-name-input"]');
    const action = await boxOf(page, '[data-testid="circle-name-action"]');

    expect(
      Math.abs(input.height - CIRCLE_NAME_ROW_HEIGHT_PX),
    ).toBeLessThanOrEqual(0.5);
    expect(
      action.height,
      "the shipped Save button measured 50px",
    ).toBeGreaterThan(input.height + 4);
  });
});

test("semantic button typography preserves the disabled-state opacity", async ({
  page,
}) => {
  const standard = buttonVariants({ size: "standard" });
  const compact = buttonVariants({ size: "compact" });
  await page.goto(
    await buildFixture(
      "semantic-button-disabled-state",
      `<button data-testid="standard-enabled" class="${standard}">Save</button>
       <button data-testid="standard-disabled" class="${standard}" disabled>Save</button>
       <button data-testid="compact-disabled" class="${compact}" disabled>Connect</button>`,
      [...standard.split(/\s+/), ...compact.split(/\s+/)],
    ),
  );

  const opacity = await page.evaluate(() => ({
    enabled: getComputedStyle(
      document.querySelector<HTMLElement>('[data-testid="standard-enabled"]')!,
    ).opacity,
    standard: getComputedStyle(
      document.querySelector<HTMLElement>('[data-testid="standard-disabled"]')!,
    ).opacity,
    compact: getComputedStyle(
      document.querySelector<HTMLElement>('[data-testid="compact-disabled"]')!,
    ).opacity,
  }));

  expect(opacity.enabled).toBe("1");
  expect(opacity.standard).toBe("0.5");
  expect(opacity.compact).toBe("0.5");
});
// ---------------------------------------------------------------------------
// 2. The Connect search row
// ---------------------------------------------------------------------------

const SEARCH_CANDIDATES = [
  ...INPUT_CLASSNAME.split(/\s+/),
  ...CONNECT_SEARCH_SHELL_CLASSNAME.split(/\s+/),
  ...CONNECT_SEARCH_SHELL_CLEARABLE_CLASSNAME.split(/\s+/),
  ...CONNECT_SEARCH_SHELL_PLAIN_CLASSNAME.split(/\s+/),
  ...CONNECT_SEARCH_ICON_CLASSNAME.split(/\s+/),
  ...CONNECT_SEARCH_VIEWPORT_CLASSNAME.split(/\s+/),
  ...CONNECT_SEARCH_INPUT_CLASSNAME.split(/\s+/),
  ...CONNECT_SEARCH_CLEAR_BUTTON_CLASSNAME.split(/\s+/),
  "size-3.5",
  "block",
  "w-full",
  "relative",
  "inline-flex",
  "justify-center",
  "whitespace-nowrap",
  "min-h-9",
  "h-9",
  // The before-geometry the mutation check reproduces.
  "px-4",
  "rounded-full",
  "text-[15px]",
  "font-semibold",
  "leading-5",
  "h-10",
  "min-h-10",
  "shrink-0",
];

/** The row exactly as Connect builds it: one full-width compact search field. */
const searchRowBody = (empty: boolean) => `<div class="block w-full">
  <div data-testid="connect-search-shell" class="${cn(
    CONNECT_SEARCH_SHELL_CLASSNAME,
    empty
      ? CONNECT_SEARCH_SHELL_PLAIN_CLASSNAME
      : CONNECT_SEARCH_SHELL_CLEARABLE_CLASSNAME,
  )}">
    <svg aria-hidden="true" viewBox="0 0 16 16" class="${CONNECT_SEARCH_ICON_CLASSNAME}"></svg>
    <div class="${CONNECT_SEARCH_VIEWPORT_CLASSNAME}">
      <input data-testid="connect-search" placeholder="${CONNECT_SEARCH_PLACEHOLDER}"
        type="text" data-slot="input" class="${cn(
          INPUT_CLASSNAME,
          CONNECT_SEARCH_INPUT_CLASSNAME,
        )}" />
    </div>
    ${empty ? "" : `<button type="button" aria-label="Clear search" class="${CONNECT_SEARCH_CLEAR_BUTTON_CLASSNAME}"><svg aria-hidden="true" viewBox="0 0 16 16" class="size-3.5"></svg></button>`}
  </div>
</div>`;

/**
 * How much room the placeholder actually has, and how much it needs.
 *
 * Width is measured by laying the string out in the field's own computed font
 * rather than estimated from a character count -- Google Sans Flex is proportional, and a
 * per-character average is wrong by enough to make a fit assertion meaningless.
 */
function probePlaceholder(text: string) {
  const shell = document.querySelector(
    '[data-testid="connect-search-shell"]',
  ) as HTMLElement | null;
  const node = document.querySelector(
    '[data-testid="connect-search"]',
  ) as HTMLInputElement | null;
  if (!shell || !node) throw new Error("missing search field");

  const style = getComputedStyle(node);
  const rect = node.getBoundingClientRect();
  const shellRect = shell.getBoundingClientRect();
  const scaleX = node.offsetWidth > 0 ? rect.width / node.offsetWidth : 1;
  const available =
    (node.clientWidth -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight)) *
    scaleX;

  const ruler = document.createElement("span");
  ruler.textContent = text;
  ruler.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font:${style.font};letter-spacing:${style.letterSpacing}`;
  document.body.appendChild(ruler);
  const needed = ruler.getBoundingClientRect().width * scaleX;
  ruler.remove();

  return {
    available,
    needed,
    fontSize: style.fontSize,
    visualFontSize: parseFloat(style.fontSize) * scaleX,
    shellHeight: shellRect.height,
    shellWidth: shellRect.width,
    inputSize: style.getPropertyValue("--connect-input-size").trim(),
    family: style.fontFamily,
  };
}

test.describe("Connect search row", () => {
  for (const width of PHONE_WIDTHS) {
    test(`placeholder is fully readable at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        await buildFixture(
          "connect-search",
          searchRowBody(true),
          SEARCH_CANDIDATES,
        ),
      );
      await fontsReady(page);

      const current = await page.evaluate(
        probePlaceholder,
        CONNECT_SEARCH_PLACEHOLDER,
      );
      expect(current.inputSize).toBe("16px");
      expect(current.fontSize).toBe(current.inputSize);
      expect(current.visualFontSize).toBeCloseTo(14, 1);
      expect(current.shellHeight).toBeCloseTo(36, 0.5);
      expect(current.family).toContain("Google Sans Flex");

      // Allow only subpixel rounding across engines.
      expect(
        current.needed,
        `"${CONNECT_SEARCH_PLACEHOLDER}" needs ${current.needed.toFixed(1)}px of ${current.available.toFixed(1)}px`,
      ).toBeLessThanOrEqual(current.available + 0.5);
    });
  }

  test("desktop search input uses the 14px body tier from the 16/14/12 scale", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(
      await buildFixture(
        "connect-search-desktop",
        searchRowBody(true),
        SEARCH_CANDIDATES,
      ),
    );
    await fontsReady(page);

    const current = await page.evaluate(
      probePlaceholder,
      CONNECT_SEARCH_PLACEHOLDER,
    );
    expect(current.fontSize).toBe("14px");
    expect(current.visualFontSize).toBeCloseTo(14, 1);
    expect(current.shellHeight).toBeCloseTo(36, 0.5);
    expect(current.family).toContain("Google Sans Flex");
  });

  test("the clear-button gutter is only reserved once there is a query", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 844 });

    await page.goto(
      await buildFixture(
        "connect-search-empty",
        searchRowBody(true),
        SEARCH_CANDIDATES,
      ),
    );
    const empty = await page.evaluate(
      probePlaceholder,
      CONNECT_SEARCH_PLACEHOLDER,
    );

    await page.goto(
      await buildFixture(
        "connect-search-typed",
        searchRowBody(false),
        SEARCH_CANDIDATES,
      ),
    );
    const typed = await page.evaluate(
      probePlaceholder,
      CONNECT_SEARCH_PLACEHOLDER,
    );

    // An empty field has no clear button in it, so it should not be holding
    // 36px back from the only thing it is showing.
    expect(empty.available).toBeGreaterThan(typed.available);
  });

  for (const width of [320, 360, 375, 390, 430] as const) {
    test(`search owns the full content row at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        await buildFixture(
          "connect-search-full-width",
          searchRowBody(true),
          SEARCH_CANDIDATES,
        ),
      );

      const field = await boxOf(page, '[data-testid="connect-search-shell"]');
      expect(field.left).toBeGreaterThanOrEqual(0);
      expect(field.right).toBeLessThanOrEqual(width + 0.5);
      expect(field.width).toBeGreaterThanOrEqual(width - PAGE_PADDING_PX * 2);
    });
  }
});

// ---------------------------------------------------------------------------
// 3. The settings-row grid, and what `stackTrailingOnMobile` really does
// ---------------------------------------------------------------------------

const ROW_CANDIDATES = [
  "grid",
  "w-full",
  "grid-cols-1",
  "grid-cols-[minmax(0,1fr)_auto]",
  "grid-cols-[minmax(0,1fr)_fit-content(58%)]",
  "sm:grid-cols-[minmax(0,1fr)_auto]",
  "items-center",
  "sm:items-center",
  "gap-x-3",
  "sm:gap-x-3",
  "gap-y-1",
  "sm:gap-y-0",
  "min-h-[56px]",
  "min-h-[72px]",
  "px-4",
  "py-2.5",
  "min-w-0",
  "h-10",
  "w-10",
  "gap-3",
  "gap-1",
  "whitespace-normal",
  "[overflow-wrap:anywhere]",
  "flex-1",
  "truncate",
  "block",
  "flex",
  "justify-end",
  "justify-between",
  "w-full",
  "sm:w-auto",
  "sm:justify-end",
  "pt-1",
  "sm:pt-0",
  "shrink-0",
  "h-11",
  "min-h-11",
  "h-8",
  "w-11",
  "min-w-11",
  "rounded-full",
  "border",
  "border-current",
  "bg-transparent",
  "p-0",
  "px-3",
  "rounded-2xl",
  "px-2.5",
  "px-0",
  "w-[72px]",
  "min-w-[72px]",
  "min-w-[100px]",
  "text-[14px]",
  "font-semibold",
  "leading-[18px]",
  "inline-flex",
  "items-center",
  "justify-center",
  "whitespace-nowrap",
];

/**
 * `SettingsRow`'s two geometries, side by side.
 *
 * These mirror the grid and trailing classes in `components/app-ui/settings-ui.tsx`
 * for `shouldStackTrailing` true and false. The point is not to re-test that
 * component -- it is to establish, in a real browser, that the prop Connect's
 * connection list was passing genuinely puts the action on a second line at
 * phone widths. The sibling JSDOM test then proves Connect no longer passes it.
 */
const rowsBody = `
<div data-testid="stacked" class="grid w-full grid-cols-1 gap-y-1 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-x-3 sm:gap-y-0 min-h-[56px] px-4 py-2.5">
  <div class="min-w-0 flex-1"><span data-testid="stacked-title" class="block min-w-0 truncate">Abdul Rashid</span></div>
  <div class="flex w-full min-w-0 justify-between pt-1 sm:w-auto sm:justify-end sm:pt-0">
    <button data-testid="stacked-action" class="inline-flex items-center justify-center whitespace-nowrap h-11 min-h-11 rounded-2xl px-2.5 text-[14px] font-semibold leading-[18px] shrink-0">Remove</button>
  </div>
</div>
<div data-testid="inline" class="grid w-full grid-cols-[minmax(0,1fr)_fit-content(58%)] items-center gap-x-3 min-h-[72px] px-4 py-2.5">
  <div class="flex min-w-0 items-center gap-3"><span class="h-10 w-10 shrink-0 rounded-full"></span><span data-testid="inline-title" class="block min-w-0 whitespace-normal [overflow-wrap:anywhere]">Ankit Kumar Singh</span></div>
  <div class="flex shrink-0 items-center justify-end gap-1 whitespace-nowrap">
    <button data-testid="inline-action" class="inline-flex h-11 min-h-11 shrink-0 items-center justify-center rounded-full bg-transparent p-0"><span data-testid="message-outline" class="inline-flex h-8 items-center rounded-full border border-current px-3">Message</span></button>
    <button data-testid="inline-trash" aria-label="Remove connection" class="inline-flex h-11 min-h-11 w-11 min-w-11 shrink-0 items-center justify-center rounded-full bg-transparent p-0"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 4h10M6 4V2h4v2m2 0-.5 10h-7L4 4" /></svg></button>
  </div>
</div>
<div data-testid="cancel-row" class="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 min-h-[56px] px-4 py-2.5">
  <div class="min-w-0 flex-1"><span class="block min-w-0 truncate">Smirthika Dharmalingam</span></div>
  <div class="flex shrink-0 items-center justify-end">
    <button data-testid="cancel-action" class="inline-flex items-center justify-center whitespace-nowrap h-11 min-h-11 rounded-2xl text-[14px] font-semibold leading-[18px] shrink-0 w-[72px] px-0">Cancel</button>
  </div>
</div>
<div data-testid="connect-row" class="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 min-h-[56px] px-4 py-2.5">
  <div class="min-w-0 flex-1"><span class="block min-w-0 truncate">Smirthi</span></div>
  <div class="flex shrink-0 items-center justify-end">
    <button data-testid="connect-action" class="inline-flex items-center justify-center whitespace-nowrap h-11 min-h-11 rounded-2xl px-2.5 text-[14px] font-semibold leading-[18px] shrink-0 min-w-[72px]">Connect</button>
  </div>
</div>`;

test.describe("Connect list rows", () => {
  for (const width of PHONE_WIDTHS) {
    test(`a connection keeps Message and removal on one line at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        await buildFixture("connect-rows", rowsBody, ROW_CANDIDATES),
      );
      await awaitProductFont(page);
      await fontsReady(page);

      expect(
        width,
        "this width is below sm: and therefore a phone",
      ).toBeLessThan(SM_BREAKPOINT_PX);

      const stackedTitle = await boxOf(page, '[data-testid="stacked-title"]');
      const stackedAction = await boxOf(page, '[data-testid="stacked-action"]');
      const inlineTitle = await boxOf(page, '[data-testid="inline-title"]');
      const inlineAction = await boxOf(page, '[data-testid="inline-action"]');
      const inlineTrash = await boxOf(page, '[data-testid="inline-trash"]');
      const messageOutline = await boxOf(page, '[data-testid="message-outline"]');

      // The bug, reproduced: with `stackTrailingOnMobile` the action starts
      // below the name's baseline -- a second line, on every iPhone.
      expect(
        stackedAction.top,
        "stackTrailingOnMobile genuinely stacks below sm:",
      ).toBeGreaterThanOrEqual(stackedTitle.bottom);

      // The current list shows Message and an icon-only remove action inline.
      expect(
        inlineAction.top,
        "the shipped row keeps Message beside the name",
      ).toBeLessThan(inlineTitle.bottom);
      expect(inlineTrash.top).toBeLessThan(inlineTitle.bottom);
      expect(inlineAction.left).toBeGreaterThanOrEqual(inlineTitle.right);
      expect(inlineAction.right).toBeLessThanOrEqual(inlineTrash.left + 0.5);
      expect(inlineTrash.right).toBeLessThanOrEqual(
        width - PAGE_PADDING_PX + 1,
      );
      expect(inlineAction.height).toBeGreaterThanOrEqual(44);
      expect(inlineTrash.height).toBeGreaterThanOrEqual(44);
      expect(messageOutline.height).toBeLessThan(inlineAction.height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  }

  test("the request action is no wider than the Connect beside it", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 844 });
    await page.goto(
      await buildFixture("connect-rows", rowsBody, ROW_CANDIDATES),
    );
    await awaitProductFont(page);
    await fontsReady(page);

    const cancel = await boxOf(page, '[data-testid="cancel-action"]');
    const connect = await boxOf(page, '[data-testid="connect-action"]');

    // "Cancel request" under a 100px floor made the least common row state the
    // widest control on the screen -- 116px against Connect's 72px.
    expect(Math.abs(cancel.width - 72)).toBeLessThanOrEqual(0.5);
    expect(cancel.width).toBeLessThanOrEqual(connect.width + 0.5);
    expect(cancel.height).toBeGreaterThanOrEqual(43.5);
    expect(cancel.height).toBeLessThanOrEqual(44.5);
  });
});

// ---------------------------------------------------------------------------
// 4. The My connections disclosure and directory menu
// ---------------------------------------------------------------------------

const DISCLOSURE_CARD_CLASSNAME =
  "relative isolate overflow-hidden rounded-[var(--app-card-radius-standard,24px)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)] ring-0";
const DISCLOSURE_ROW_SHELL_CLASSNAME =
  "group/settings-row relative isolate overflow-hidden bg-transparent [--settings-row-py:10px]";
const DISCLOSURE_TRIGGER_CLASSNAME =
  "relative isolate grid w-full appearance-none overflow-hidden border-0 bg-transparent px-[var(--settings-row-px)] py-[var(--settings-row-py)] text-left min-h-[56px] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-[var(--settings-row-gap)]";
const DISCLOSURE_MAIN_CLASSNAME =
  "relative z-0 flex min-w-0 items-center gap-[var(--settings-row-gap)]";
const DISCLOSURE_ICON_CLASSNAME =
  "inline-flex h-7 w-7 shrink-0 items-center justify-center self-center rounded-[7px]";
const DISCLOSURE_TITLE_CLASSNAME = "ui-text-row-label min-w-0 flex-1 truncate";
const DISCLOSURE_TRAILING_WRAPPER_CLASSNAME =
  "relative z-0 flex max-w-full shrink-0 items-center justify-end self-center gap-2.5 pr-0.5 sm:pr-1";

const DISCLOSURE_CANDIDATES = [
  "mx-auto w-full max-w-[720px]",
  DISCLOSURE_CARD_CLASSNAME,
  DISCLOSURE_ROW_SHELL_CLASSNAME,
  DISCLOSURE_TRIGGER_CLASSNAME,
  DISCLOSURE_MAIN_CLASSNAME,
  DISCLOSURE_ICON_CLASSNAME,
  DISCLOSURE_TITLE_CLASSNAME,
  DISCLOSURE_TRAILING_WRAPPER_CLASSNAME,
  CONNECT_CONNECTIONS_SUMMARY_TRAILING_CLASSNAME,
  CONNECT_CONNECTIONS_SUMMARY_COUNT_CLASSNAME,
  CONNECT_CONNECTIONS_SUMMARY_CHEVRON_CLASSNAME,
].flatMap((className) => className.split(/\s+/));

const disclosureBody = `<section class="mx-auto w-full max-w-[720px]">
  <div class="${DISCLOSURE_CARD_CLASSNAME}">
    <div class="${DISCLOSURE_ROW_SHELL_CLASSNAME}">
      <button type="button" data-testid="connections-trigger" class="${DISCLOSURE_TRIGGER_CLASSNAME}">
        <span class="${DISCLOSURE_MAIN_CLASSNAME}">
          <span aria-hidden="true" class="${DISCLOSURE_ICON_CLASSNAME}">
            <svg width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="6" r="3" /></svg>
          </span>
          <span data-testid="connections-title" class="${DISCLOSURE_TITLE_CLASSNAME}">My connections</span>
        </span>
        <span data-testid="connections-trailing" class="${DISCLOSURE_TRAILING_WRAPPER_CLASSNAME}">
          <span class="${CONNECT_CONNECTIONS_SUMMARY_TRAILING_CLASSNAME}">
            <span class="${CONNECT_CONNECTIONS_SUMMARY_COUNT_CLASSNAME}">9,999</span>
            <svg data-testid="connections-chevron" aria-hidden="true" class="${CONNECT_CONNECTIONS_SUMMARY_CHEVRON_CLASSNAME}" viewBox="0 0 16 16"><path d="m4 6 4 4 4-4" /></svg>
          </span>
        </span>
      </button>
    </div>
  </div>
</section>`;

test.describe("Connect disclosure row", () => {
  for (const width of [320, 768] as const) {
    test(`stays a full-width single row at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        await buildFixture(
          "connect-connections-disclosure",
          disclosureBody,
          DISCLOSURE_CANDIDATES,
        ),
      );
      await awaitProductFont(page);
      await fontsReady(page);

      const trigger = await boxOf(page, '[data-testid="connections-trigger"]');
      const title = await boxOf(page, '[data-testid="connections-title"]');
      const trailing = await boxOf(
        page,
        '[data-testid="connections-trailing"]',
      );
      const chevron = await boxOf(page, '[data-testid="connections-chevron"]');

      expect(trigger.height, "touch target").toBeGreaterThanOrEqual(56);
      expect(trigger.left).toBeGreaterThanOrEqual(PAGE_PADDING_PX - 1);
      expect(trigger.right).toBeLessThanOrEqual(width - PAGE_PADDING_PX + 1);
      expect(
        title.right,
        "title does not collide with count",
      ).toBeLessThanOrEqual(trailing.left + 0.5);
      expect(title.top).toBeLessThan(trailing.bottom);
      expect(trailing.top).toBeLessThan(title.bottom);
      expect(chevron.right).toBeLessThanOrEqual(trigger.right);

      const scrollWidth = await page.evaluate(
        () => document.documentElement.scrollWidth,
      );
      expect(scrollWidth).toBeLessThanOrEqual(width);
    });
  }
});

test("Connect directory menu is opaque in light and dark themes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    await buildFixture(
      "connect-directory-menu",
      `<div data-testid="directory-menu" class="${CONNECT_DIRECTORY_MENU_CLASSNAME}">People</div>`,
      CONNECT_DIRECTORY_MENU_CLASSNAME.split(/\s+/),
    ),
  );

  for (const dark of [false, true]) {
    await page.evaluate((enabled) => {
      document.documentElement.classList.toggle("dark", enabled);
    }, dark);

    const alpha = await page.getByTestId("directory-menu").evaluate((el) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = "rgba(0, 0, 0, 0)";
      context.fillStyle = getComputedStyle(el).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data[3];
    });

    expect(alpha, dark ? "dark menu alpha" : "light menu alpha").toBe(255);
  }
});

test("Connect web directory popover uses legible floating material", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    await buildFixture(
      "connect-web-directory-popover",
      `<div data-testid="directory-menu" class="${CONNECT_WEB_DIRECTORY_POPOVER_CLASSNAME}">People</div>`,
      CONNECT_WEB_DIRECTORY_POPOVER_CLASSNAME.split(/\s+/),
    ),
  );

  for (const dark of [false, true]) {
    await page.evaluate((enabled) => {
      document.documentElement.classList.toggle("dark", enabled);
    }, dark);

    const result = await page.getByTestId("directory-menu").evaluate((el) => {
      const computed = getComputedStyle(el);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = "rgba(0, 0, 0, 0)";
      context.fillStyle = computed.backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return {
        alpha: context.getImageData(0, 0, 1, 1).data[3],
        backdropFilter:
          computed.backdropFilter || computed.webkitBackdropFilter,
        boxShadow: computed.boxShadow,
      };
    });

    expect(result.alpha, dark ? "dark popover alpha" : "light popover alpha")
      .toBeGreaterThanOrEqual(229);
    expect(result.backdropFilter).not.toBe("none");
    expect(result.boxShadow).not.toBe("none");
    expect(CONNECT_WEB_DIRECTORY_POPOVER_CLASSNAME).not.toContain("absolute");
  }
});
