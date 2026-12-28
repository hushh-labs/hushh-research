import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  awaitProductFont,
  productFontStyle,
  stripAppFontFaces,
} from "./fixtures/product-font";
import {
  APP_SHELL_FRAME_CLASSNAME,
  APP_SHELL_MAX_WIDTHS,
} from "../components/app-ui/app-page-shell";
import { resolveTopShellFrameMaxWidth } from "../components/app-ui/top-bar-route-extension";
import {
  resolveSignedInShellContentOffset,
  resolveTopShellGeometryStyle,
} from "../components/app-ui/signed-in-shell-content-offset";
import {
  CONNECT_PAGE_CONTENT_CLASSNAME,
  CONNECT_WRAPPING_TEXT_CLASSNAME,
  CONNECT_WRAPPING_TITLE_ROW_CLASSNAME,
} from "../app/connect/connect-surface-layout";

/**
 * Connect owns an in-page segmented control, but it visually joins the fixed
 * app bar once pinned. The tab surface starts at the top mask's solid edge so
 * the mask can dissolve over the tabs themselves. There is therefore no empty
 * fade-tail band for list content to cross and no observer-timed cover.
 *
 * Run with: npm run test:layout-contracts
 */
const WIDTHS = [320, 360, 393, 600, 1440] as const;
const SLACK_PX = 2;
const PAGE_HEADER_HEIGHT_PX = 34;
const SURFACE_STRIP_HEIGHT_PX = 38;

function connectClassName(name: string): string {
  const source = fs.readFileSync(
    path.join(process.cwd(), "app/connect/page-client.tsx"),
    "utf8",
  );
  const match = source.match(new RegExp(`const ${name} =\\s*("[^"]+");`));
  if (!match) throw new Error(`Missing Connect layout constant: ${name}`);
  return JSON.parse(match[1]) as string;
}

const STICKY_HEADER_CLASSNAME = connectClassName(
  "CONNECT_STICKY_HEADER_CLASSNAME",
);
const STICKY_SEARCH_CLASSNAME = connectClassName(
  "CONNECT_STICKY_SEARCH_CLASSNAME",
);

async function buildStylesheet(candidates: string[]): Promise<string> {
  const webappRoot = process.cwd();
  const { compile } = (await import(
    pathToFileURL(
      path.join(webappRoot, "node_modules/tailwindcss/dist/lib.mjs"),
    ).href
  )) as {
    compile: (
      css: string,
      opts: unknown,
    ) => Promise<{ build: (values: string[]) => string }>;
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
  return stripAppFontFaces(compiler.build(candidates));
}

function inlineStyle(style: Record<string, unknown>): string {
  return Object.entries(style)
    .map(([name, value]) => `${name}: ${String(value)};`)
    .join(" ");
}

function shellMarkup(): string {
  const offset = resolveSignedInShellContentOffset({
    shellVisible: true,
    routeLayoutMode: "standard",
    localOffset: "0px",
  });
  const shellStyle = inlineStyle({
    ...offset.style,
    ...resolveTopShellGeometryStyle({ hasTabs: false }),
  });

  return `<div data-app-shell-root="true" style="${shellStyle}">
    <div data-app-top-bar style="position:fixed;inset-inline:0;top:0;z-index:50;height:var(--top-shell-live-height);">
      <div data-app-top-bar-solid style="height:var(--top-shell-mask-solid-height);background:#f5f5f7;"></div>
    </div>
    <div data-app-scroll-root="true" style="position:fixed;inset:0;overflow-y:auto;">
      <div data-app-shell-top-spacer="true" aria-hidden></div>
      <main class="app-page-shell ${APP_SHELL_FRAME_CLASSNAME} ${APP_SHELL_MAX_WIDTHS.agent}" data-app-density="compact" data-app-shell-width="agent">
        <div class="app-page-header-region w-full min-w-0">
          <div data-page-header style="height:${PAGE_HEADER_HEIGHT_PX}px;background:#c8c8d0;">Connect</div>
        </div>
        <div data-connect-content class="app-page-content-region w-full ${CONNECT_PAGE_CONTENT_CLASSNAME}">
          <div class="surface-stack surface-stack-compact">
            <div data-connect-stack class="relative space-y-3 sm:space-y-4">
              <div data-testid="connect-sticky-header" class="${STICKY_HEADER_CLASSNAME}">
                <div data-strip style="height:${SURFACE_STRIP_HEIGHT_PX}px;background:#e8e8ed;">Connections / Circles</div>
              </div>
              <div data-my-connections style="height:900px;background:#dddde2;">
                <div data-contact-row class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2.5">
                  <div data-contact-title class="${CONNECT_WRAPPING_TITLE_ROW_CLASSNAME}">
                    <span data-contact-name class="${CONNECT_WRAPPING_TEXT_CLASSNAME}">Kushal Trivedi</span>
                    <span data-contact-badge class="h-5 shrink-0 rounded-full px-1.5 text-[10px] leading-none">From contacts</span>
                  </div>
                  <button class="h-11 min-h-11 shrink-0 rounded-xl px-2.5">Remove</button>
                </div>
                <div data-person-row class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2.5">
                  <div class="min-w-0">
                    <span data-person-title class="${CONNECT_WRAPPING_TEXT_CLASSNAME}">24E2100221 Mayank Featherstonehaugh-Rajendran</span>
                    <span data-person-description class="${CONNECT_WRAPPING_TEXT_CLASSNAME}">m***k@extraordinarily-long-university-domain.example</span>
                  </div>
                  <button data-person-action class="h-8 min-h-8 shrink-0 rounded-2xl px-2.5">Connect</button>
                </div>
              </div>
              <div data-testid="connect-search-row" class="${STICKY_SEARCH_CLASSNAME}">
                <div style="height:44px;background:#cfe0f5;">Search people</div>
              </div>
              <div data-directory style="height:1600px;background:#d5d5dd;">Directory results</div>
            </div>
          </div>
        </div>
      </main>
    </div>
  </div>`;
}

async function writeFixture(): Promise<string> {
  const css = await buildStylesheet([
    "app-page-shell",
    "app-page-content-region",
    "app-page-header-region",
    "surface-stack",
    "surface-stack-compact",
    "relative",
    "space-y-3",
    "sm:space-y-4",
    ...CONNECT_PAGE_CONTENT_CLASSNAME.split(" "),
    ...CONNECT_WRAPPING_TEXT_CLASSNAME.split(" "),
    ...CONNECT_WRAPPING_TITLE_ROW_CLASSNAME.split(" "),
    "grid",
    "grid-cols-[minmax(0,1fr)_auto]",
    "items-center",
    "gap-x-3",
    "px-4",
    "py-2.5",
    "min-w-0",
    "h-8",
    "min-h-8",
    "h-5",
    "h-11",
    "min-h-11",
    "shrink-0",
    "rounded-full",
    "rounded-xl",
    "px-1.5",
    "rounded-2xl",
    "px-2.5",
    "text-[10px]",
    "leading-none",
    ...APP_SHELL_FRAME_CLASSNAME.split(" "),
    APP_SHELL_MAX_WIDTHS.agent,
    ...STICKY_HEADER_CLASSNAME.split(" "),
    ...STICKY_SEARCH_CLASSNAME.split(" "),
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connect-sticky-header-"));
  fs.writeFileSync(path.join(dir, "fixture.css"), css);
  fs.writeFileSync(
    path.join(dir, "fixture.html"),
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${productFontStyle()}body{margin:0}</style><link rel="stylesheet" href="fixture.css"></head><body data-ambient-chrome-primed="true">${shellMarkup()}<script>(function(){var header=document.querySelector('[data-testid="connect-sticky-header"]');var stack=document.querySelector('[data-connect-stack]');stack.style.setProperty('--connect-sticky-header-height',Math.ceil(header.getBoundingClientRect().height)+'px');})();</script></body></html>`,
  );
  return `file://${path.join(dir, "fixture.html")}`;
}

test.describe("connect sticky header", () => {
  for (const width of WIDTHS) {
    test(`long directory identities still wrap safely at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(await writeFixture());
      await awaitProductFont(page);

      const result = await page.evaluate(() => {
        const row = document.querySelector<HTMLElement>("[data-person-row]")!;
        const action = document.querySelector<HTMLElement>(
          "[data-person-action]",
        )!;
        const metrics = [
          "[data-person-title]",
          "[data-person-description]",
        ].map((selector) => {
          const node = document.querySelector<HTMLElement>(selector)!;
          const style = getComputedStyle(node);
          return {
            clientWidth: node.clientWidth,
            scrollWidth: node.scrollWidth,
            clientHeight: node.clientHeight,
            scrollHeight: node.scrollHeight,
            textOverflow: style.textOverflow,
            whiteSpace: style.whiteSpace,
          };
        });
        return {
          metrics,
          actionRight: action.getBoundingClientRect().right,
          rowRight: row.getBoundingClientRect().right,
        };
      });

      for (const metric of result.metrics) {
        expect(metric.scrollWidth).toBeLessThanOrEqual(metric.clientWidth + 1);
        expect(metric.scrollHeight).toBeLessThanOrEqual(
          metric.clientHeight + 1,
        );
        expect(metric.textOverflow).not.toBe("ellipsis");
        expect(metric.whiteSpace).not.toBe("nowrap");
      }
      expect(result.actionRight).toBeLessThanOrEqual(result.rowRight + 1);
    });
  }

  for (const width of [320, 393, 600, 640, 768, 1440] as const) {
    test(`contact badge keeps its responsive identity row at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(await writeFixture());
      await awaitProductFont(page);

      const geometry = await page.evaluate(() => {
        const title = document.querySelector<HTMLElement>(
          "[data-contact-title]",
        )!;
        const name = document.querySelector<HTMLElement>(
          "[data-contact-name]",
        )!;
        const badge = document.querySelector<HTMLElement>(
          "[data-contact-badge]",
        )!;
        const titleStyle = getComputedStyle(title);
        const nameBox = name.getBoundingClientRect();
        const badgeBox = badge.getBoundingClientRect();

        return {
          direction: titleStyle.flexDirection,
          nameBottom: nameBox.bottom,
          nameLeft: nameBox.left,
          nameRight: nameBox.right,
          badgeTop: badgeBox.top,
          badgeLeft: badgeBox.left,
        };
      });

      if (width < 640) {
        expect(geometry.direction).toBe("column");
        expect(geometry.badgeTop).toBeGreaterThanOrEqual(
          geometry.nameBottom - SLACK_PX,
        );
        expect(
          Math.abs(geometry.badgeLeft - geometry.nameLeft),
        ).toBeLessThanOrEqual(SLACK_PX);
      } else {
        expect(geometry.direction).toBe("row");
        expect(geometry.badgeTop).toBeLessThan(geometry.nameBottom);
        expect(geometry.badgeLeft).toBeGreaterThan(geometry.nameRight);
      }
    });
  }

  // From 1024px the top row sits on the screen gutters instead; workspace-column covers it.
  for (const width of [390, 768] as const) {
    test(`Connect top header title aligns left/right edges with attached tabs and search at ${width}px`, async ({
      page,
    }) => {
      const resolvedMaxWidth = resolveTopShellFrameMaxWidth({
        extensionWidth: "connect",
        breadcrumbWidth: "content",
        pathname: "/one/connect",
      });
      const css = await buildStylesheet([
        ...APP_SHELL_FRAME_CLASSNAME.split(" "),
        APP_SHELL_MAX_WIDTHS.agent,
        "mx-auto",
        "w-full",
        "flex",
        "flex-col",
        "items-center",
        "justify-between",
        "max-w-[calc(var(--app-shell-agent)-2*var(--page-inline-gutter-standard))]",
        "pt-1",
        "pb-2",
        "space-y-1.5",
        "rounded-[10px]",
        "rounded-full",
        "h-9",
        "h-11",
        "bg-background",
      ]);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connect-header-symmetry-"));
      fs.writeFileSync(path.join(dir, "fixture.css"), css);
      fs.writeFileSync(
        path.join(dir, "fixture.html"),
        `<!doctype html><html data-ambient-chrome-primed="true"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${productFontStyle()}body{margin:0;background:var(--background);}</style><link rel="stylesheet" href="fixture.css"></head><body>
          <div data-app-top-bar style="position:fixed;inset-inline:0;top:0;z-index:50;">
            <div class="${APP_SHELL_FRAME_CLASSNAME} app-top-shell-frame flex w-full flex-col" style="max-width: var(--app-workspace-frame-max-width, ${resolvedMaxWidth});">
              <div data-testid="top-app-bar-header" class="flex h-11 w-full items-center justify-between">
                <nav data-testid="top-app-bar-breadcrumb-trail" style="font-size:18px;font-weight:600;">Connect</nav>
                <div data-testid="top-app-bar-actions" style="width:36px;height:36px;border-radius:9999px;background:#cbd5e1;"></div>
              </div>
              <div data-testid="top-bar-route-extension" class="w-full">
                <div data-top-bar-extension-content="true" class="mx-auto w-full max-w-[calc(var(--app-shell-agent)-2*var(--page-inline-gutter-standard))] pt-1 pb-2 space-y-1.5">
                  <div data-testid="connect-tabs" class="h-9 w-full rounded-[10px]" style="background:#e2e8f0;"></div>
                  <div data-testid="connect-search" class="h-9 w-full rounded-full" style="background:#e2e8f0;"></div>
                </div>
              </div>
            </div>
          </div>
        </body></html>`,
      );

      await page.setViewportSize({ width, height: 844 });
      await page.goto(`file://${path.join(dir, "fixture.html")}`);
      await awaitProductFont(page);

      const geometry = await page.evaluate(() => {
        const title = document.querySelector<HTMLElement>('[data-testid="top-app-bar-breadcrumb-trail"]')!.getBoundingClientRect();
        const actions = document.querySelector<HTMLElement>('[data-testid="top-app-bar-actions"]')!.getBoundingClientRect();
        const tabs = document.querySelector<HTMLElement>('[data-testid="connect-tabs"]')!.getBoundingClientRect();
        const search = document.querySelector<HTMLElement>('[data-testid="connect-search"]')!.getBoundingClientRect();
        return {
          titleLeft: title.left,
          tabsLeft: tabs.left,
          searchLeft: search.left,
          actionsRight: actions.right,
          tabsRight: tabs.right,
          searchRight: search.right,
        };
      });

      expect(Math.abs(geometry.titleLeft - geometry.tabsLeft)).toBeLessThanOrEqual(SLACK_PX);
      expect(Math.abs(geometry.titleLeft - geometry.searchLeft)).toBeLessThanOrEqual(SLACK_PX);
      expect(Math.abs(geometry.actionsRight - geometry.tabsRight)).toBeLessThanOrEqual(SLACK_PX);
      expect(Math.abs(geometry.actionsRight - geometry.searchRight)).toBeLessThanOrEqual(SLACK_PX);

      const proofDir = process.env.MOTION_LAYOUT_PROOF_DIR;
      if (proofDir) {
        fs.mkdirSync(proofDir, { recursive: true });
        await page.screenshot({
          path: path.join(proofDir, `connect-header-symmetry-${width}.png`),
        });
      }
    });
  }

  for (const width of [390, 1280] as const) {
    for (const dark of [false, true] as const) {
      test(`Connect Find people filter chips sit at optimal spacing above People selector at ${width}px ${dark ? "dark" : "light"}`, async ({
        page,
      }) => {
        const css = await buildStylesheet([
          "flex",
          "flex-col",
          "gap-2.5",
          "mt-1.5",
          "pt-1",
          "w-full",
        ]);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connect-filter-gap-"));
        fs.writeFileSync(path.join(dir, "fixture.css"), css);
        fs.writeFileSync(
          path.join(dir, "fixture.html"),
          `<!doctype html><html class="${dark ? "dark" : ""}" data-ambient-chrome-primed="true" data-top-shell-has-extension="true"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${productFontStyle()}
            body { margin: 0; }
            .pill-hit {
              box-sizing: border-box;
              display: inline-flex;
              align-items: center;
              min-height: 44px;
              height: 44px;
              padding: 0 12px;
              border-inline-width: 0;
              border-block: 4px solid transparent;
              background-clip: padding-box;
              background-color: #ffffff;
            }
          </style><link rel="stylesheet" href="fixture.css"></head><body>
            <div data-app-shell-root="true" style="--top-inset:0px;--top-systembar-row-gap:4px;--top-bar-h:56px;--top-tabs-total:0px;--top-fade-active:22px;--top-shell-reserved-height:60px;--top-shell-extension-h:0px;--app-top-content-offset:92px;">
              <div data-app-top-bar style="position:fixed;inset-inline:0;top:0;z-index:50;height:var(--top-shell-reserved-height);">
                <div data-testid="top-bar-route-extension" style="position:absolute;inset-inline:0;top:var(--top-shell-reserved-height);">
                  <div data-top-bar-extension-content="true" class="pt-1 w-full">
                    <div data-testid="connect-sticky-header" class="flex w-full flex-col gap-2.5">
                      <div style="height:36px;"></div>
                      <div data-testid="connect-search-row">
                        <div style="height:44px;"></div>
                        <div role="group" aria-label="Filter people search" class="mt-1.5">
                          <div style="display:flex;gap:8px;">
                            <button type="button" data-filter-chip class="pill-hit">All</button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              <div data-app-scroll-root="true" style="position:fixed;inset:0;overflow-y:auto;">
                <div data-app-shell-top-spacer="true" aria-hidden></div>
                <main data-connect-page="" data-route-body>
                  <button type="button" data-people-trigger class="pill-hit">People</button>
                </main>
              </div>
            </div>
          </body></html>`,
        );

        await page.setViewportSize({ width, height: 844 });
        await page.goto(`file://${path.join(dir, "fixture.html")}`);
        await awaitProductFont(page);

        const syncExtensionHeight = async () => {
          await page.evaluate(() => {
            const ext = document.querySelector<HTMLElement>(
              '[data-testid="top-bar-route-extension"]',
            )!;
            const h = Math.ceil(ext.getBoundingClientRect().height);
            document.documentElement.style.setProperty(
              "--top-shell-extension-h",
              `${h}px`,
            );
          });
        };

        await syncExtensionHeight();
        const visibleMetrics = await page.evaluate(() => {
          const filter = document
            .querySelector<HTMLElement>("[data-filter-chip]")!
            .getBoundingClientRect();
          const people = document
            .querySelector<HTMLElement>("[data-people-trigger]")!
            .getBoundingClientRect();
          const hitGap = people.top - filter.bottom;
          const visualBorderGap = people.top + 4 - (filter.bottom - 4);
          return { hitGap, visualBorderGap };
        });

        expect(visibleMetrics.hitGap).toBeGreaterThanOrEqual(2);
        expect(Math.abs(visibleMetrics.hitGap - 4)).toBeLessThanOrEqual(SLACK_PX);
        expect(Math.abs(visibleMetrics.visualBorderGap - 12)).toBeLessThanOrEqual(
          SLACK_PX,
        );

        await page.evaluate(() => {
          const searchRow = document.querySelector<HTMLElement>(
            '[data-testid="connect-search-row"]',
          )!;
          searchRow.setAttribute("hidden", "");
        });
        await syncExtensionHeight();

        const hiddenMetrics = await page.evaluate(() => {
          const ext = document
            .querySelector<HTMLElement>('[data-testid="top-bar-route-extension"]')!
            .getBoundingClientRect();
          const body = document
            .querySelector<HTMLElement>("[data-route-body]")!
            .getBoundingClientRect();
          return { spacerGap: body.top - ext.bottom };
        });

        expect(Math.abs(hiddenMetrics.spacerGap - 10)).toBeLessThanOrEqual(SLACK_PX);
      });
    }
  }
});
