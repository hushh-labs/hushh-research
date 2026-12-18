import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";

export type BrowserFixtureModule = {
  entry: string;
  assets: ReadonlyMap<string, string>;
};

export function readBrowserFixtureModule(outDir: string, entry = "fixture.js"): BrowserFixtureModule {
  const assets = new Map<string, string>();
  for (const name of readdirSync(outDir, { recursive: true })) {
    if (/\.[cm]?js$/.test(name)) {
      assets.set(name, readFileSync(path.join(outDir, name), "utf8"));
    }
  }
  if (!assets.has(entry)) throw new Error(`Missing browser fixture entry ${entry}`);
  return { entry, assets };
}

const nextMount = new WeakMap<Page, number>();

export async function serveBrowserFixtureModule(page: Page, fixtureOrigin: string, fixture: BrowserFixtureModule): Promise<string> {
  const mount = (nextMount.get(page) ?? 0) + 1;
  nextMount.set(page, mount);
  const prefix = `/_playwright-fixture/${mount}/`;
  await page.route(
    url => url.origin === fixtureOrigin && url.pathname.startsWith(prefix),
    async route => {
      const name = new URL(route.request().url()).pathname.slice(prefix.length);
      const body = fixture.assets.get(name);
      await route.fulfill(body === undefined ? { status: 404 } : {
        contentType: "text/javascript",
        headers: { "Access-Control-Allow-Origin": "*" },
        body,
      });
    },
  );
  return `${fixtureOrigin}${prefix}${fixture.entry}`;
}

export async function mountBrowserFixtureModule(page: Page, fixture: BrowserFixtureModule): Promise<void> {
  const origin = new URL(page.url()).origin;
  const fixtureOrigin = origin === "null" ? "http://one-ui-fixture.test" : origin;
  const url = await serveBrowserFixtureModule(page, fixtureOrigin, fixture);
  await page.addScriptTag({ type: "module", url });
}
