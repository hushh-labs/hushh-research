import { launchOptions } from "./fixtures/smoothness-and-craft";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { installLayoutProbe, verifyLayout } from "./fixtures/two-user-layout";
import { liveExchange } from "./fixtures/two-user-live-exchange";
import { lockLive, readLiveScope, restorePrivateScope, setLiveScope, unlockLive } from "./fixtures/two-user-live-vault";

const target = process.env.PLAYWRIGHT_BASE_URL;
const offline = target === undefined;
type Role = "A" | "B";
type Fault = "stale" | "storage" | "none";
type Markers = { answer: string; sibling: string; draft: string };
const markers = (): Markers => ({
  answer: "work-" + randomUUID(), sibling: "other-" + randomUUID(), draft: "draft-" + randomUUID(),
});

test.use({ trace: "off", screenshot: "off", video: "off", launchOptions });
test.describe.configure({ mode: offline ? "default" : "serial", retries: 0 });

let script: string;
test.beforeAll(async () => {
  if (!offline) return;
  const { build } = await import("vite");
  const result = await build({
    configFile: false, logLevel: "error",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      lib: { entry: resolve("e2e/fixtures/two-user-exchange-fixture.ts"), name: "ExchangeFixture", formats: ["iife"] },
    },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!bundle || !("output" in bundle)) throw new Error("Missing offline bundle");
  const chunk = bundle.output.find(file => file.type === "chunk");
  if (!chunk || chunk.type !== "chunk") throw new Error("Missing offline bundle");
  script = chunk.code;
});

const css = `
  :root { color-scheme: light dark; font: 16px system-ui }
  body { margin:0; background:Canvas; color:CanvasText }
  /* Anchor the changing breadcrumb. Centering variable-width text moves its painted origin. */
  [data-testid=top-app-bar-row] { margin:0 16px; text-align:start; padding:12px }
  [data-app-scroll-root] { height:24vh; text-align:center }
  nav { position:fixed; bottom:18px; left:5%; width:90%; display:flex; touch-action:pan-y }
  nav button { width:25%; min-width:0; padding:0 }
  button { min-height:44px }
  [aria-checked=true] { outline:2px solid Highlight }
  article { overflow-wrap:anywhere }
`;

// One shared in-memory authority. Each page gets only its own capability.
// No route falls through to DNS, and neither user gets the other's storage.
async function mountOffline(owner: Page, requester: Page, data: Markers, fault: Fault) {
  let state = "idle";
  for (const [role, page] of [["A", owner], ["B", requester]] as const) {
    await page.exposeFunction("relay", (action: string) => {
      if (action === "ask" && role === "B" && ["idle", "declined"].includes(state)) state = "pending";
      else if (role === "A" && action === "approve" && state === "pending") state = "approved";
      else if (role === "A" && action === "decline" && state === "pending") state = "declined";
      else if (role === "A" && action === "revoke" && state === "approved") state = "revoked";
      else if (action !== "read") throw new Error("Invalid exchange transition");
      return { state, answer: role === "B" && state === "approved" ? data.answer : undefined };
    });
    await page.context().route("**/*", route => route.request().isNavigationRequest()
      ? route.fulfill({ contentType: "text/html", body: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><body data-role="${role}" data-fault="${fault}"><div id="root"></div>` })
      : route.abort());
    await page.goto("https://exchange.invalid/");
    await page.addScriptTag({ content: script });
    await click(page, "Unlock vault");
  }
}

async function click(page: Page, name: string) {
  await page.getByRole("button", { name, exact: true }).click();
}

async function verifyToggle(owner: Page) {
  const toggle = owner.getByRole("switch", { name: "Work summary" });
  for (const enabled of [true, false]) {
    let visible: boolean;
    if (offline) {
      await expect(toggle).toHaveAttribute("aria-checked", String(!enabled));
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", String(enabled));
      await click(owner, "Discover");
      const catalog = await owner.locator("[data-catalog]").textContent();
      if (catalog !== "Work summary" && catalog !== "Private") throw new Error("Unknown discovery result");
      visible = catalog === "Work summary";
    } else {
      await setLiveScope(owner, enabled);
      visible = await readLiveScope(owner);
    }
    if (visible !== enabled) throw new Error(enabled ? "Missing public scope" : "Stale scope advertisement");
  }
}

async function offlineExchange(owner: Page, requester: Page, data: Markers) {
  const sibling = owner.getByLabel("Private draft");
  await sibling.fill(data.sibling);
  await expect(sibling).toHaveValue(data.sibling);
  for (const decision of ["Decline", "Approve work summary"]) {
    await click(requester, "Request work summary");
    await click(owner, "Check delivery");
    await expect(owner.locator("[data-exchange]")).toHaveText("pending");
    await click(owner, decision);
    await click(requester, "Check delivery");
    const approved = decision !== "Decline";
    await expect(requester.locator("[data-exchange]")).toHaveText(approved ? "approved" : "declined");
    await expect(requester.locator("article")).toHaveText(approved ? data.answer : "");
    await expect(requester.locator("body")).not.toContainText(data.sibling);
  }
  await expect(sibling).toHaveValue(data.sibling);
  await sibling.fill("");
  await click(owner, "Revoke");
  await click(requester, "Check delivery");
  await expect(requester.locator("[data-exchange]")).toHaveText("revoked");
  await expect(requester.locator("article")).toBeEmpty();
}

async function assertRetired(page: Page, data: Partial<Markers>) {
  const residue = await page.evaluate(canaries => {
    const contains = (text: string) => canaries.some(value => text.includes(value));
    for (const store of [localStorage, sessionStorage]) {
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i)!;
        if (contains(key) || contains(store.getItem(key) ?? "")) return "storage";
      }
    }
    if (contains(document.documentElement.outerHTML) ||
        Array.from(document.querySelectorAll("textarea,input")).some(el =>
          contains((el as HTMLInputElement).value))) return "document";
    return null;
  }, Object.values(data));
  if (residue) throw new Error("Private marker in " + residue);
}

async function offlineLock(owner: Page, data: Markers) {
  const tab = (name: string) => owner.getByRole("radio", { name, exact: true });
  await tab("One").click();
  const draft = owner.getByLabel("Private draft");
  await draft.fill(data.draft);
  await tab("Feed").click();
  await expect(draft).toBeHidden();
  await expect(draft).toHaveValue(data.draft);
  await click(owner, "Lock vault");
  await expect(owner.getByRole("button", { name: "Unlock vault" })).toBeVisible();
  await expect(draft).toHaveCount(0);
  await assertRetired(owner, data);
  await click(owner, "Unlock vault");
  await expect(draft).toHaveValue("");
}

function liveOrigin() {
  if (!target || process.env.E2E_ALLOW_SYNTHETIC_EXCHANGE !== "1" ||
      process.env.DEBUG || process.env.PWDEBUG) throw new Error("Controlled rehearsal required");
  const url = new URL(target);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const staging = /^(dev|uat)\.one\.hussh\.ai$/.test(url.hostname) && url.protocol === "https:";
  if (!(staging || (local && /^https?:$/.test(url.protocol))) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid rehearsal origin");
  const a = process.env.E2E_USER_A_STATE_PATH;
  const b = process.env.E2E_USER_B_STATE_PATH;
  for (const key of ["E2E_USER_A_ID", "E2E_PKM_SCOPE", "E2E_PKM_SCOPE_HANDLE", "E2E_EXCHANGE_THREAD_ID",
    "E2E_USER_A_ALIAS", "E2E_USER_B_ALIAS", "E2E_USER_A_VAULT_PASSPHRASE", "E2E_USER_B_VAULT_PASSPHRASE"]) {
    if (!process.env[key]?.trim()) throw new Error("Missing synthetic rehearsal settings");
  }
  if (!a || !b || resolve(a) === resolve(b)) throw new Error("Independent browser states required");
  return url.origin;
}

async function runPair(browser: Browser, width: number, colorScheme: "light" | "dark", fault: Fault) {
  const data = markers();
  const baseURL = offline ? undefined : liveOrigin();
  const context = (role: Role) => browser.newContext({
    baseURL, colorScheme, viewport: { width, height: 844 }, hasTouch: width === 390,
    isMobile: width === 390, serviceWorkers: "block",
    storageState: offline ? undefined : process.env["E2E_USER_" + role + "_STATE_PATH"],
  });
  let phase = "owner browser state";
  const first = await context("A");
  try {
    phase = "requester browser state";
    const second = await context("B");
    first.setDefaultTimeout(15_000);
    second.setDefaultTimeout(15_000);
    try {
      const owner = await first.newPage();
      const requester = await second.newPage();
      const errors: string[] = [];
      for (const page of [owner, requester]) {
        page.on("pageerror", () => errors.push("page"));
        page.on("console", message => { if (message.type() === "error") errors.push("console"); });
      }
      await installLayoutProbe(owner);
      if (offline) {
        await mountOffline(owner, requester, data, fault);
        if (fault === "storage") return await offlineLock(owner, data);
      } else {
        phase = "vault unlock and private scope preflight";
        await owner.goto("/one/pkm");
        await unlockLive(owner, "A");
        if (await readLiveScope(owner)) throw new Error("Test scope must start private");
      }
      expect(await owner.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
        .toBe(colorScheme === "dark");
      try {
        phase = "scope transition and ordinary discovery";
        await verifyToggle(owner);
      } finally {
        if (!offline) await restorePrivateScope(owner);
      }
      if (offline) {
        await offlineExchange(owner, requester, data);
        await verifyLayout(owner);
        await offlineLock(owner, data);
      } else {
        await liveExchange(owner, requester, data);
        phase = "retained tab navigation and layout";
        await owner.goto("/one");
        await unlockLive(owner, "A");
        await verifyLayout(owner);
        phase = "vault teardown and unlock";
        await lockLive(owner, data.draft);
        await assertRetired(owner, data);
        await unlockLive(owner, "A");
        await assertRetired(owner, { draft: data.draft });
      }
      phase = "browser console and page errors";
      expect(errors).toEqual([]);
    } finally {
      await second.close();
    }
  } catch (error) {
    if (offline || (error instanceof Error && error.message.startsWith("Live exchange failed at "))) throw error;
    throw new Error("Rehearsal failed at " + phase);
  } finally {
    await first.close();
  }
}

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${offline ? "offline" : "controlled live"} exchange · ${width}px · ${theme}`, async ({ browser, browserName }) => {
      test.skip(browserName !== "chromium", "Requires Chromium touch dispatch and LayoutShift");
      test.setTimeout(offline ? 30_000 : 240_000);
      if (offline) await runPair(browser, width, theme, "none");
      else {
        try {
          await runPair(browser, width, theme, "none");
        } catch (error) {
          if (error instanceof Error && /^(Live exchange|Rehearsal) failed at /.test(error.message)) throw error;
          throw new Error("Controlled rehearsal failed. Verify the isolated test accounts and active stage.");
        }
      }
    });
  }
}

if (offline) {
  for (const [fault, message] of [
    ["stale", "Stale scope advertisement"], ["storage", "Private marker in storage"],
  ] as const) {
    test("offline detector rejects " + fault, async ({ browser, browserName }) => {
      test.skip(browserName !== "chromium");
      await expect(runPair(browser, 390, "light", fault)).rejects.toThrow(message);
    });
  }
}
