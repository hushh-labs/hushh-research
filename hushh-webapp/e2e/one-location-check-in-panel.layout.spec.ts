import { expect, test, type Page } from "@playwright/test";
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
  CHECK_IN_CATEGORY_CHIP_CLASSNAME,
  CHECK_IN_CATEGORY_ROW_CLASSNAME,
  CHECK_IN_DRAWER_TITLE_CLASSNAME,
  CHECK_IN_LEGEND_CLASSNAME,
  CHECK_IN_LEGEND_FALLBACK_TOP,
  CHECK_IN_NOTE_TEXTAREA_CLASSNAME,
  CHECK_IN_PANEL_DESKTOP_WIDTH_REM,
  CHECK_IN_PLACE_DISTANCE_CLASSNAME,
  CHECK_IN_PLACE_META_CLASSNAME,
  CHECK_IN_PLACE_NAME_CLASSNAME,
  CHECK_IN_PLACE_ROW_CLASSNAME,
  CHECK_IN_PLACE_ROW_OFF_CLASSNAME,
  CHECK_IN_PLACE_ROW_ON_CLASSNAME,
  CHECK_IN_RATING_COMPOSER_CLASSNAME,
  CHECK_IN_SECTION_TITLE_CLASSNAME,
  CHECK_IN_SHEET_MOBILE_MAX_HEIGHT_CLASSNAME,
  CHECK_IN_STAR_GLYPH_OFF_CLASSNAME,
  CHECK_IN_STAR_GLYPH_ON_CLASSNAME,
  CHECK_IN_STAR_ROW_CLASSNAME,
  CHECK_IN_STAR_TARGET_CLASSNAME,
  CHECK_IN_SUBSECTION_TITLE_CLASSNAME,
  CHECK_OUT_BUTTON_VARIANT,
} from "../components/one-location/nearby-check-in/check-in-panel-layout";
import { buttonVariants } from "../lib/ui/button-variants";
import { cn } from "../lib/utils";

/**
 * The nearby Check-In panel, measured in a real browser.
 *
 * The sibling JSDOM suite proves this panel renders the right words and calls
 * the right service methods. It cannot prove any of the four things this file
 * exists for, because JSDOM applies no CSS and measures every box as 0x0:
 *
 *   1. "Check out" is not painted destructive red. A `className` assertion
 *      cannot see that — every button in this system carries
 *      `aria-invalid:ring-destructive/20` in its base class, so a substring
 *      check passes on a red button. Only the computed background proves it.
 *   2. Eight category chips stay on ONE scrollable row at 320px. Wrapped to
 *      three rows they push the place list below the fold on an iPhone SE,
 *      and the list is the thing being chosen from.
 *   3. A long venue name gives up its own width instead of pushing the
 *      distance off the row, and the distance never wraps.
 *   4. The desktop rail leaves the map the majority of the viewport. Check-in
 *      is a question about the map; a panel that outgrows it inverts the
 *      screen.
 *
 * Every class string is IMPORTED from `check-in-panel-layout`, the module the
 * sheet itself imports, so this cannot drift into measuring a replica.
 *
 * Run with: npm run test:layout-contracts
 */

/** Every common iPhone width. `sm:` is 640px, so all of these ship. */
const PHONE_WIDTHS = [320, 360, 375, 390, 430] as const;

/** Where the bottom sheet becomes the desktop side rail (`md:` is 768px). */
const DESKTOP_WIDTHS = [768, 1024, 1440, 1920] as const;

/** The app's horizontal page padding at phone widths, as a conservative floor. */
const PAGE_PADDING_PX = 16;

/** iOS Human Interface Guidelines' minimum tap target. */
const MIN_TAP_TARGET_PX = 44;

/**
 * The chip height this product already ships across Location (`size="sm"` →
 * `min-h-9`). Asserted as a floor so a future compaction cannot shrink it
 * further; it is deliberately not raised here, because these chips are the
 * same control as the Location tab strip and changing their height is a
 * different change to a different set of screens.
 */
const MIN_CHIP_HEIGHT_PX = 36;

/**
 * How wide the whole chip set is allowed to be, in CSS px.
 *
 * Viewport-independent on purpose: the set's width is a property of the
 * labels, not of the screen.
 *
 * Measured: thirteen chips including Café and Stays are 949px.
 * Previously eleven chips were 847px. Eight were 632px, and the two multi-word
 * labels they replaced were 765px. The set grew because Worship, Civic and More
 * were added -- three categories that previously matched no chip at all, so the
 * places in them were unreachable the moment any chip was tapped. A wider
 * scroller is the price of that, and it is only a scroller: `MIN_VISIBLE_CHIPS`
 * below is what actually guards reachability, and it is unchanged because the
 * three are appended after the leading ones.
 */
const MAX_CATEGORY_SCROLL_EXTENT_PX = 980;

/**
 * How many chips must be reachable at each width without scrolling at all.
 *
 * Measured against the shipped labels inside the panel's own `p-5`, which is
 * why 320px asks for three and not four: 40px of panel padding is 40px of chip
 * row. A person who can see three choices and a fourth part-way in knows to
 * swipe; one who can see two does not.
 */
const MIN_VISIBLE_CHIPS: Record<number, number> = {
  320: 3,
  360: 4,
  375: 4,
  390: 4,
  430: 5,
};

/**
 * The most of a desktop viewport the panel may take.
 *
 * At 768px the 416px rail is already 54% — that is the narrowest desktop the
 * rail appears on and the map is genuinely squeezed there, so the ceiling is
 * set at the widest the rail may ever be in ABSOLUTE terms instead, and the
 * share is asserted only from 1024px up where "the map stays dominant" is a
 * meaningful claim.
 */
const MAX_PANEL_SHARE_FROM_1024 = 0.42;

const cachedStylesheets = new Map<string, string>();

/**
 * The real stylesheet, compiled once per candidate set per worker.
 *
 * `globals.css` rather than a bare `@import "tailwindcss"`: everything measured
 * here resolves through custom properties defined there — `--app-destructive`,
 * `--app-neutral-fill`, `--app-accent`, and `ui-text-button-label`, which sets
 * the button label to 17px. Compiling without it would measure a 16px system
 * font against colours that do not exist.
 */
async function buildStylesheet(candidates: string[]): Promise<string> {
  const key = candidates.join(" ");
  const cached = cachedStylesheets.get(key);
  if (cached) return cached;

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

  // `@source` widens the scanner across the component tree for the real build.
  // Here the candidate list is explicit, so leaving them in would scan
  // thousands of files for utilities already named.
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
            ? path.join(webappRoot, "node_modules/tw-animate-css/dist/tw-animate.css")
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
  const css = stripAppFontFaces(compiler.build(candidates));
  cachedStylesheets.set(key, css);
  return css;
}

async function buildFixture(
  name: string,
  body: string,
  candidates: string[],
  theme: "light" | "dark" = "light",
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  const css = await buildStylesheet(candidates);

  fs.writeFileSync(path.join(dir, "fixture.css"), css);
  fs.writeFileSync(
    path.join(dir, "fixture.html"),
    `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${productFontStyle()}</style>
<link rel="stylesheet" href="fixture.css"></head>
<body style="margin:0">${body}</body></html>`,
  );
  return `file://${path.join(dir, "fixture.html")}`;
}

/**
 * The class attribute a button really carries.
 *
 * Composed through the component's own `buttonVariants` and `cn`, never by
 * concatenating strings: tailwind-merge is what decides which of two competing
 * background utilities survives, and a fixture that skipped it would measure a
 * class list the app never renders.
 */
const buttonClass = (
  variant: "default" | "secondary" | "destructive",
  size: "sm" | "default",
  className = "",
) => cn(buttonVariants({ variant, size, className }));

/** Every utility the fixtures below use that is not already in an import. */
const HARNESS_CLASSES = [
  "flex flex-col gap-4 p-5 w-full min-w-0 min-h-0 flex-1",
  "items-center justify-between gap-3 shrink-0 rounded-full",
  "text-sm font-semibold text-xs text-muted-foreground",
  "block truncate min-w-0 flex-1 mt-3 space-y-2 overflow-y-auto",
  "h-4 w-4 border relative",
].join(" ");

/**
 * A replica of `PLACE_CATEGORIES` in the sheet, because this fixture is CSS-only
 * and cannot import a React module.
 *
 * It goes stale SILENTLY -- a spec measuring eight chips while the app ships
 * eleven still passes -- so `nearby-check-in-sheet.test.tsx` asserts the two
 * lists match. Change one, change the other.
 */
const CATEGORY_LABELS = [
  "All",
  "Food",
  "Café",
  "Health",
  "Shops",
  "Hotels",
  "Rentals",
  "Education",
  "Leisure",
  "Transit",
  "Worship",
  "Civic",
  "More",
];

/** The longest realistic venue name plus the longest realistic category. */
const LONGEST_PLACE = {
  name: "Aetherius Highstreet Residential Tower Block E Clubhouse",
  meta: "Apartment Building",
  distance: "487 m",
};

function placeRow(
  name: string,
  meta: string,
  distance: string,
  selected: boolean,
) {
  return `<button data-place class="${cn(
    CHECK_IN_PLACE_ROW_CLASSNAME,
    selected ? CHECK_IN_PLACE_ROW_ON_CLASSNAME : CHECK_IN_PLACE_ROW_OFF_CLASSNAME,
  )}">
  <span data-pin class="h-4 w-4 shrink-0"></span>
  <span class="min-w-0 flex-1">
    <span data-place-name class="${CHECK_IN_PLACE_NAME_CLASSNAME}">${name}</span>
    <span data-place-meta class="${CHECK_IN_PLACE_META_CLASSNAME}">${meta}</span>
  </span>
  <span data-place-distance class="${CHECK_IN_PLACE_DISTANCE_CLASSNAME}">${distance}</span>
</button>`;
}

/** The pre-check-in panel: chips, place rows, the primary action. */
const setupBody = `
<div data-panel class="flex flex-col gap-4 p-5">
  <div data-chips class="${CHECK_IN_CATEGORY_ROW_CLASSNAME}" aria-label="Nearby place categories">
    ${CATEGORY_LABELS.map(
      (label, index) =>
        `<button data-chip class="${buttonClass(
          index === 0 ? "default" : "secondary",
          "sm",
          CHECK_IN_CATEGORY_CHIP_CLASSNAME,
        )}">${label}</button>`,
    ).join("")}
  </div>
  <div data-places class="mt-3 space-y-2">
    ${placeRow(LONGEST_PLACE.name, LONGEST_PLACE.meta, LONGEST_PLACE.distance, true)}
    ${placeRow("Making Memories", "Gift Shop", "13 m", false)}
  </div>
  <button data-check-in class="${buttonClass(
    "default",
    "default",
    "h-12 min-h-12 w-full",
  )}">Check in</button>
</div>`;

/** The checked-in panel. Its only control is the one this file is named for. */
const activeBody = `
<div data-panel class="flex flex-col gap-4 p-5">
  <button data-check-out class="${buttonClass(
    // Imported, so reinstating variant="destructive" in the component fails
    // here rather than silently shipping.
    CHECK_OUT_BUTTON_VARIANT === "secondary" ? "secondary" : "destructive",
    "default",
    "w-full",
  )}">Check out</button>
  <button data-destructive-reference class="${buttonClass(
    "destructive",
    "default",
    "w-full",
  )}">Reference</button>
</div>`;

const CANDIDATES = [
  HARNESS_CLASSES,
  CHECK_IN_CATEGORY_ROW_CLASSNAME,
  CHECK_IN_CATEGORY_CHIP_CLASSNAME,
  CHECK_IN_DRAWER_TITLE_CLASSNAME,
  CHECK_IN_SECTION_TITLE_CLASSNAME,
  CHECK_IN_SUBSECTION_TITLE_CLASSNAME,
  CHECK_IN_PLACE_ROW_CLASSNAME,
  CHECK_IN_PLACE_ROW_OFF_CLASSNAME,
  CHECK_IN_PLACE_ROW_ON_CLASSNAME,
  CHECK_IN_PLACE_NAME_CLASSNAME,
  CHECK_IN_PLACE_META_CLASSNAME,
  CHECK_IN_PLACE_DISTANCE_CLASSNAME,
  // Every constant measured below must be here, or Tailwind compiles the
  // fixture stylesheet without it and each assertion passes against an
  // unstyled box.
  CHECK_IN_STAR_ROW_CLASSNAME,
  CHECK_IN_STAR_TARGET_CLASSNAME,
  CHECK_IN_STAR_GLYPH_ON_CLASSNAME,
  CHECK_IN_STAR_GLYPH_OFF_CLASSNAME,
  CHECK_IN_RATING_COMPOSER_CLASSNAME,
  CHECK_IN_NOTE_TEXTAREA_CLASSNAME,
  buttonClass("default", "sm", CHECK_IN_CATEGORY_CHIP_CLASSNAME),
  CHECK_IN_LEGEND_CLASSNAME,
  CHECK_IN_SHEET_MOBILE_MAX_HEIGHT_CLASSNAME,
  "fixed inset-x-0 bottom-0 h-dvh w-full md:inset-y-0 md:left-auto md:right-0 md:h-full md:max-h-none md:w-[var(--check-in-rail-width)]",
  "pointer-events-none absolute inset-x-0 top-0 z-30 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 p-4 pt-[max(1rem,env(safe-area-inset-top))] sm:grid-cols-[1fr_auto_1fr]",
  "h-14 w-14 min-h-11 list-none pl-[1.125rem] font-normal text-foreground h-2.5 w-2.5 size-4 size-5 rounded-md",
  buttonClass("secondary", "sm", CHECK_IN_CATEGORY_CHIP_CLASSNAME),
  buttonClass("default", "default", "h-12 min-h-12 w-full"),
  buttonClass("secondary", "default", "w-full"),
  buttonClass("destructive", "default", "w-full"),
]
  .join(" ")
  .split(/\s+/)
  .filter(Boolean);

const fontsReady = (page: Page) =>
  page.evaluate(() => document.fonts.ready.then(() => undefined));

async function openSetup(page: Page, width: number) {
  await page.setViewportSize({ width, height: 844 });
  await page.goto(
    await buildFixture(
      "check-in-panel-setup",
      `<div style="width:${width - PAGE_PADDING_PX * 2}px;margin:0 auto">${setupBody}</div>`,
      CANDIDATES,
    ),
  );
  await awaitProductFont(page);
  await fontsReady(page);
}

const hierarchyBody = `
<aside data-type-panel class="app-page-shell flex flex-col gap-4 p-5">
  <h1 data-drawer-title data-slot="sheet-title" class="${CHECK_IN_DRAWER_TITLE_CLASSNAME}">Check in nearby</h1>
  <section>
    <h2 data-section-title class="${CHECK_IN_SECTION_TITLE_CLASSNAME}">Nearby places</h2>
    <h3 data-subsection-title class="${CHECK_IN_SUBSECTION_TITLE_CLASSNAME}">Still finding you</h3>
    <button data-type-chip class="${buttonClass(
      "secondary",
      "sm",
      CHECK_IN_CATEGORY_CHIP_CLASSNAME,
    )}">Health</button>
  </section>
</aside>`;

async function openHierarchy(page: Page, width: number) {
  await page.setViewportSize({ width, height: 844 });
  await page.goto(
    await buildFixture(
      "check-in-panel-type-hierarchy",
      hierarchyBody,
      CANDIDATES,
    ),
  );
  await awaitProductFont(page);
  await fontsReady(page);
}

// ---------------------------------------------------------------------------
// 1. The drawer keeps one stable, readable type ladder
// ---------------------------------------------------------------------------

test.describe("Check-in drawer typography has one semantic ladder", () => {
  for (const width of [320, 768, 1440] as const) {
    test(`keeps H1, H2, H3 and filter controls distinct at ${width}px`, async ({
      page,
    }) => {
      await openHierarchy(page, width);

      const type = await page.evaluate(() => {
        const read = (selector: string) => {
          const node = document.querySelector(selector) as HTMLElement | null;
          if (!node) throw new Error(`missing ${selector}`);
          const style = getComputedStyle(node);
          return {
            size: parseFloat(style.fontSize),
            line: parseFloat(style.lineHeight),
            weight: Number(style.fontWeight),
            height: node.getBoundingClientRect().height,
            whiteSpace: style.whiteSpace,
          };
        };
        return {
          h1: read("[data-drawer-title]"),
          h2: read("[data-section-title]"),
          h3: read("[data-subsection-title]"),
          chip: read("[data-type-chip]"),
        };
      });

      expect(type.h1).toMatchObject({ size: 24, line: 30, weight: 600 });
      expect(type.h2).toMatchObject({ size: 20, line: 25, weight: 600 });
      expect(type.h3).toMatchObject({ size: 17, line: 22, weight: 600 });
      expect(type.h1.size).toBeGreaterThan(type.h2.size);
      expect(type.h2.size).toBeGreaterThan(type.h3.size);

      expect(type.chip.size).toBe(width < 640 ? 14 : 15);
      expect(type.chip.line).toBe(width < 640 ? 18 : 20);
      expect(type.chip.size).toBeLessThan(type.h3.size);
      expect(type.chip.height).toBeGreaterThanOrEqual(MIN_CHIP_HEIGHT_PX);
      expect(type.chip.whiteSpace).toBe("nowrap");
    });
  }
});

// ---------------------------------------------------------------------------
// 2. Check out is a normal action, not a destructive one
// ---------------------------------------------------------------------------

test.describe("Check out is not painted as destruction", () => {
  test("renders the neutral fill, not the destructive one", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      await buildFixture("check-in-panel-active", activeBody, CANDIDATES),
    );
    await awaitProductFont(page);
    await fontsReady(page);

    const measured = await page.evaluate(() => {
      const read = (selector: string) => {
        const el = document.querySelector(selector);
        if (!el) throw new Error(`missing ${selector}`);
        const cs = getComputedStyle(el as HTMLElement);
        return { background: cs.backgroundColor, color: cs.color };
      };
      const root = getComputedStyle(document.documentElement);
      return {
        checkOut: read("[data-check-out]"),
        destructive: read("[data-destructive-reference]"),
        neutralToken: root.getPropertyValue("--app-neutral-fill").trim(),
        destructiveToken: root.getPropertyValue("--app-destructive").trim(),
      };
    });

    // Both tokens must exist, or the comparison below proves nothing.
    expect(measured.neutralToken).not.toBe("");
    expect(measured.destructiveToken).not.toBe("");

    // The reference button IS red — this is the control that shows the
    // assertion can tell the two apart at all.
    expect(measured.destructive.background).not.toBe(
      measured.checkOut.background,
    );
    expect(measured.checkOut.background).not.toBe(
      measured.destructive.background,
    );

    // And it is not white-on-solid, the destructive foreground pairing.
    expect(measured.checkOut.color).not.toBe("rgb(255, 255, 255)");

    // The red channel of a destructive fill dominates; a neutral fill does not.
    const channels = (value: string) =>
      (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
    const [checkOutR, checkOutG, checkOutB] = channels(
      measured.checkOut.background,
    );
    expect(checkOutR - Math.max(checkOutG, checkOutB)).toBeLessThan(24);
  });
});

// ---------------------------------------------------------------------------
// 3. Thirteen category chips, one scrollable row, no clipping
// ---------------------------------------------------------------------------

test.describe("Category chips stay on one usable row", () => {
  for (const width of PHONE_WIDTHS) {
    test(`are one scrollable row at ${width}px`, async ({ page }) => {
      await openSetup(page, width);

      const chips = await page.evaluate(() =>
        [...document.querySelectorAll("[data-chip]")].map((el) => {
          const node = el as HTMLElement;
          const box = node.getBoundingClientRect();
          return {
            label: node.textContent?.trim() ?? "",
            top: Math.round(box.top * 100) / 100,
            height: Math.round(box.height * 100) / 100,
            scrollWidth: node.scrollWidth,
            clientWidth: node.clientWidth,
          };
        }),
      );

      expect(chips).toHaveLength(CATEGORY_LABELS.length);

      // One row: every chip shares a top edge. Only `flex-wrap` breaks this.
      expect(new Set(chips.map((chip) => chip.top)).size).toBe(1);

      for (const chip of chips) {
        // No label clipped inside its own chip.
        expect(
          chip.scrollWidth,
          `${chip.label} clips at ${width}px`,
        ).toBeLessThanOrEqual(chip.clientWidth + 1);
        expect(
          chip.height,
          `${chip.label} is under the shipped chip height`,
        ).toBeGreaterThanOrEqual(MIN_CHIP_HEIGHT_PX);
      }

      // The row itself scrolls rather than overflowing the panel.
      const row = await page.evaluate(() => {
        const node = document.querySelector("[data-chips]") as HTMLElement;
        const panel = document.querySelector("[data-panel]") as HTMLElement;
        const rowBox = node.getBoundingClientRect();
        return {
          overflowX: getComputedStyle(node).overflowX,
          right: rowBox.right,
          panelRight: panel.getBoundingClientRect().right,
          clientWidth: node.clientWidth,
          scrollWidth: node.scrollWidth,
          // How many chips a person can reach without scrolling at all.
          fullyVisible: [...node.querySelectorAll("[data-chip]")].filter(
            (chip) => chip.getBoundingClientRect().right <= rowBox.right + 0.5,
          ).length,
        };
      });
      expect(["auto", "scroll"]).toContain(row.overflowX);
      expect(row.right).toBeLessThanOrEqual(row.panelRight + 1);

      // The two assertions that actually bind the labels.
      //
      // A flex row with `overflow-x-auto` never wraps, so "one row" above can
      // only ever catch someone adding `flex-wrap`. What a long label really
      // costs is REACH, and both numbers below were measured rather than
      // assumed. Shipped one-word labels: 632px of scroll extent, and 3/4/4/4/5
      // chips in view across the five widths. Restoring "Food & drink" and
      // "Shops & services": 765px, and 2/3/3/3/4 chips. Every one of the ten
      // numbers moves the wrong way, so this block fails at all five widths on
      // that mutation — verified.
      expect(
        row.scrollWidth,
        "the whole chip set got wider",
      ).toBeLessThanOrEqual(MAX_CATEGORY_SCROLL_EXTENT_PX);
      expect(
        row.fullyVisible,
        `only ${row.fullyVisible} chips reachable without scrolling at ${width}px`,
      ).toBeGreaterThanOrEqual(MIN_VISIBLE_CHIPS[width]);
    });
  }
});

// ---------------------------------------------------------------------------
// 4. A long place name never costs the distance its column
// ---------------------------------------------------------------------------

test.describe("Place rows survive the longest venue name", () => {
  for (const width of PHONE_WIDTHS) {
    test(`keep the distance on the row at ${width}px`, async ({ page }) => {
      await openSetup(page, width);

      const rows = await page.evaluate(() =>
        [...document.querySelectorAll("[data-place]")].map((el) => {
          const node = el as HTMLElement;
          const rowBox = node.getBoundingClientRect();
          const name = node.querySelector(
            "[data-place-name]",
          ) as HTMLElement;
          const meta = node.querySelector(
            "[data-place-meta]",
          ) as HTMLElement;
          const distance = node.querySelector(
            "[data-place-distance]",
          ) as HTMLElement;
          const distanceBox = distance.getBoundingClientRect();
          const nameBox = name.getBoundingClientRect();
          return {
            height: Math.round(rowBox.height * 100) / 100,
            right: rowBox.right,
            nameLines: Math.round(
              nameBox.height / parseFloat(getComputedStyle(name).lineHeight),
            ),
            nameOverflows: name.scrollWidth > name.clientWidth,
            nameEllipsis: getComputedStyle(name).textOverflow,
            metaLines: Math.round(
              meta.getBoundingClientRect().height /
                parseFloat(getComputedStyle(meta).lineHeight),
            ),
            distanceHeight: Math.round(distanceBox.height * 100) / 100,
            distanceLineHeight: parseFloat(
              getComputedStyle(distance).lineHeight,
            ),
            distanceRight: distanceBox.right,
            distanceWidth: distanceBox.width,
          };
        }),
      );

      for (const row of rows) {
        // The row is a tap target.
        expect(row.height).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX);
        // The name and its supporting line are one line each. A wrapped name
        // doubles every row and pushes the list below the fold.
        expect(row.nameLines).toBe(1);
        expect(row.metaLines).toBe(1);
        // When the name IS too long, it truncates rather than pushing.
        expect(row.nameEllipsis).toBe("ellipsis");
        // The distance keeps its own column, on one line, inside the row.
        expect(row.distanceWidth).toBeGreaterThan(0);
        expect(
          Math.round(row.distanceHeight / row.distanceLineHeight),
        ).toBe(1);
        expect(row.distanceRight).toBeLessThanOrEqual(row.right + 1);
      }
    });
  }

  for (const width of PHONE_WIDTHS) {
    test(`do not scroll the panel sideways at ${width}px`, async ({ page }) => {
      await openSetup(page, width);
      const overflow = await page.evaluate(() => ({
        body: document.body.scrollWidth - document.body.clientWidth,
        panel: (() => {
          const node = document.querySelector("[data-panel]") as HTMLElement;
          return node.scrollWidth - node.clientWidth;
        })(),
      }));
      expect(overflow.body).toBeLessThanOrEqual(1);
      expect(overflow.panel).toBeLessThanOrEqual(1);
    });
  }

  test("keeps the primary action a full-width tap target at 320px", async ({
    page,
  }) => {
    await openSetup(page, 320);
    const cta = await page.evaluate(() => {
      const node = document.querySelector("[data-check-in]") as HTMLElement;
      const panel = document.querySelector("[data-panel]") as HTMLElement;
      const box = node.getBoundingClientRect();
      return {
        height: Math.round(box.height * 100) / 100,
        width: Math.round(box.width * 100) / 100,
        panelWidth: Math.round(
          panel.getBoundingClientRect().width * 100,
        ) / 100,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      };
    });
    expect(cta.height).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX);
    expect(cta.scrollWidth).toBeLessThanOrEqual(cta.clientWidth + 1);
    // Full width of the panel's content box (the panel carries p-5).
    expect(cta.width).toBeGreaterThan(cta.panelWidth - 45);
  });
});

// ---------------------------------------------------------------------------
// 5. The desktop rail leaves the map dominant
// ---------------------------------------------------------------------------

test.describe("The desktop rail does not outgrow the map", () => {
  for (const width of DESKTOP_WIDTHS) {
    test(`keeps the map the larger surface at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        await buildFixture(
          "check-in-panel-rail",
          `<div data-rail style="width:${CHECK_IN_PANEL_DESKTOP_WIDTH_REM}rem">${setupBody}</div>`,
          CANDIDATES,
        ),
      );
      await awaitProductFont(page);
      await fontsReady(page);

      const railWidth = await page.evaluate(
        () =>
          (document.querySelector("[data-rail]") as HTMLElement)
            .getBoundingClientRect().width,
      );

      // The rail is a fixed measure, not a share of the window: it must not
      // grow with the screen.
      expect(railWidth).toBeCloseTo(CHECK_IN_PANEL_DESKTOP_WIDTH_REM * 16, 0);

      if (width >= 1024) {
        expect(railWidth / width).toBeLessThan(MAX_PANEL_SHARE_FROM_1024);
      }
    });
  }
});

/**
 * The rating step's whole layout contract is one sentence: choosing a star must
 * not change the pane's height.
 *
 * The map puts a ResizeObserver on this sheet and republishes
 * `map.setPadding()` on every height change, so a composer that swaps a helper
 * line for a textarea by growing would settle the camera a second time in the
 * middle of the interaction. JSDOM cannot see any of this; only a real browser
 * can.
 */
test.describe("the rating step does not move the map", () => {
  const ratingBody = (withNote: boolean) => `
    <section style="width:100%">
      <div class="${CHECK_IN_STAR_ROW_CLASSNAME}" data-testid="stars">
        ${[1, 2, 3, 4, 5]
          .map(
            (n) => `<span class="${CHECK_IN_STAR_TARGET_CLASSNAME}" data-testid="star-${n}">
              <span class="${
                withNote && n <= 4
                  ? CHECK_IN_STAR_GLYPH_ON_CLASSNAME
                  : CHECK_IN_STAR_GLYPH_OFF_CLASSNAME
              }"></span>
            </span>`,
          )
          .join("")}
      </div>
      <div class="${CHECK_IN_RATING_COMPOSER_CLASSNAME}" data-testid="composer">
        ${
          withNote
            ? `<textarea class="${CHECK_IN_NOTE_TEXTAREA_CLASSNAME}" data-testid="note">${"a very long note ".repeat(
                40,
              )}</textarea>`
            : `<p>Tap a star to rate. Only you see this.</p>`
        }
      </div>
    </section>`;

  async function composerHeight(page: Page, withNote: boolean) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      await buildFixture(
        `check-in-rating-${withNote ? "note" : "empty"}`,
        ratingBody(withNote),
        CANDIDATES,
      ),
    );
    await awaitProductFont(page);
    await fontsReady(page);
    return page.getByTestId("composer").boundingBox();
  }

  test("reserves one composer height whether or not a star has been chosen", async ({
    page,
  }) => {
    const before = await composerHeight(page, false);
    const after = await composerHeight(page, true);

    expect(before?.height).toBeTruthy();
    // Not "roughly": the whole point is that the number does not move.
    expect(after?.height).toBe(before?.height);
  });

  test("does not let a long note grow the box", async ({ page }) => {
    // `components/ui/textarea.tsx` ships `field-sizing-content`, which grows
    // with what you type. `field-sizing-fixed` is the override that stops it,
    // and this is what proves the override survived.
    await composerHeight(page, true);
    const note = await page.getByTestId("note").boundingBox();

    expect(note?.height).toBeLessThanOrEqual(80);
  });

  test("gives every star a 44px target on the narrowest phone", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto(
      await buildFixture("check-in-rating-320", ratingBody(false), CANDIDATES),
    );
    await awaitProductFont(page);
    await fontsReady(page);

    const tops = new Set<number>();
    for (const n of [1, 2, 3, 4, 5]) {
      const box = await page.getByTestId(`star-${n}`).boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX);
      expect(box?.height).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX);
      tops.add(Math.round(box?.y ?? 0));
    }
    // One row, never wrapped: five 44px targets fit inside 320px.
    expect(tops.size).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 7. Header, nearby legend, and Check-in sheet never collide (390x844 & 1280x800, Light & Dark)
// ---------------------------------------------------------------------------

test.describe("Header, nearby legend, and check-in sheet clearance", () => {
  type LegendVariant = "two-line" | "three-line-focus" | "checked-in";

  function legendHtml(variant: LegendVariant) {
    if (variant === "checked-in") {
      return `
        <details class="min-w-0">
          <summary class="flex min-h-11 list-none items-center gap-2 rounded-md text-foreground">
            <span class="size-5 shrink-0 rounded-full"></span>
            <span class="min-w-0 flex-1">You’re checked in</span>
            <span class="size-4 shrink-0"></span>
          </summary>
        </details>
        <span class="pl-[1.125rem] font-normal text-muted-foreground">500 m around your place</span>`;
    }
    if (variant === "three-line-focus") {
      return `
        <span class="flex items-center gap-2">
          <span class="size-5 shrink-0 rounded-full"></span>
          <span class="truncate text-foreground">You are here</span>
        </span>
        <span class="flex items-center gap-2">
          <span class="h-2.5 w-2.5 shrink-0 rounded-full"></span>
          <span class="truncate text-foreground">Checking in at Aetherius Highstreet Clubhouse</span>
        </span>
        <span class="pl-[1.125rem] font-normal text-muted-foreground">500 m around you</span>`;
    }
    return `
      <span class="flex items-center gap-2">
        <span class="size-5 shrink-0 rounded-full"></span>
        <span class="truncate text-foreground">You are here</span>
      </span>
      <span class="pl-[1.125rem] font-normal text-muted-foreground">500 m around you</span>`;
  }

  function surfaceHtml(variant: LegendVariant) {
    return `
      <main class="relative h-dvh w-full" style="height:100dvh;width:100vw;position:relative;overflow:hidden;">
        <header data-testid="header" class="pointer-events-none absolute inset-x-0 top-0 z-30 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 p-4 pt-[max(1rem,env(safe-area-inset-top))] sm:grid-cols-[1fr_auto_1fr]">
          <div class="h-14 w-14 rounded-full"></div>
          <div class="h-14 w-14 justify-self-end rounded-full"></div>
        </header>
        <div data-testid="legend" class="${CHECK_IN_LEGEND_CLASSNAME}" style="top:${CHECK_IN_LEGEND_FALLBACK_TOP}">
          ${legendHtml(variant)}
        </div>
        <aside data-testid="sheet" style="--check-in-rail-width:${CHECK_IN_PANEL_DESKTOP_WIDTH_REM}rem" class="fixed inset-x-0 bottom-0 h-dvh ${CHECK_IN_SHEET_MOBILE_MAX_HEIGHT_CLASSNAME} md:inset-y-0 md:left-auto md:right-0 md:h-full md:max-h-none md:w-[var(--check-in-rail-width)]">
          ${setupBody}
        </aside>
      </main>`;
  }

  for (const theme of ["light", "dark"] as const) {
    for (const variant of ["two-line", "three-line-focus", "checked-in"] as const) {
      test(`keeps >= 12px vertical clearance at 390x844 (${theme}, ${variant})`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(
          await buildFixture(`check-in-clearance-390-${theme}-${variant}`, surfaceHtml(variant), CANDIDATES, theme),
        );
        await awaitProductFont(page);
        await fontsReady(page);

        const rects = await page.evaluate(() => {
          const h = document.querySelector("[data-testid='header']")!.getBoundingClientRect();
          const l = document.querySelector("[data-testid='legend']")!.getBoundingClientRect();
          const s = document.querySelector("[data-testid='sheet']")!.getBoundingClientRect();
          return {
            headerBottom: Math.round(h.bottom * 100) / 100,
            legendTop: Math.round(l.top * 100) / 100,
            legendBottom: Math.round(l.bottom * 100) / 100,
            legendHeight: Math.round(l.height * 100) / 100,
            sheetTop: Math.round(s.top * 100) / 100,
          };
        });
        testInfo.annotations.push({ type: "geometry", description: JSON.stringify(rects) });
        expect(rects.legendTop).toBeGreaterThanOrEqual(rects.headerBottom);
        expect(rects.sheetTop - rects.legendBottom).toBeGreaterThanOrEqual(12);
      });
    }

    test(`keeps legend clear of header and desktop side rail at 1280x800 (${theme})`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(
        await buildFixture(`check-in-clearance-1280-${theme}`, surfaceHtml("checked-in"), CANDIDATES, theme),
      );
      await awaitProductFont(page);
      await fontsReady(page);

      const rects = await page.evaluate(() => {
        const h = document.querySelector("[data-testid='header']")!.getBoundingClientRect();
        const l = document.querySelector("[data-testid='legend']")!.getBoundingClientRect();
        const s = document.querySelector("[data-testid='sheet']")!.getBoundingClientRect();
        return {
          headerBottom: Math.round(h.bottom * 100) / 100,
          legendTop: Math.round(l.top * 100) / 100,
          legendRight: Math.round(l.right * 100) / 100,
          sheetLeft: Math.round(s.left * 100) / 100,
        };
      });
      testInfo.annotations.push({ type: "geometry", description: JSON.stringify(rects) });
      expect(rects.legendTop).toBeGreaterThanOrEqual(rects.headerBottom);
      expect(rects.sheetLeft - rects.legendRight).toBeGreaterThan(100);
    });
  }
});
