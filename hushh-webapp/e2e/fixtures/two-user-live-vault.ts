import { expect, type Page, type Response, type Route } from "@playwright/test";

const timeout = 15_000;
const observations = new WeakMap<Page, { owner: string; advertised: boolean }>();

function target(page: Page) {
  const scope = process.env.E2E_PKM_SCOPE ?? "";
  const match = /^attr\.([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\.\*$/.exec(scope);
  if (!match) throw new Error("Expected a seeded E2E_PKM_SCOPE section wildcard");
  const [, domain, section] = match;
  const toggle = page.getByTestId(`memory-group-${section}`).getByRole("switch");
  return { scope, domain, toggle };
}

function discovery(response: Response) {
  const url = new URL(response.url());
  return response.request().method() === "GET" &&
    url.origin === new URL(response.frame().url()).origin &&
    /^\/api\/pkm\/scopes\/[^/]+$/.test(url.pathname);
}

async function observe(page: Page, response: Response) {
  if (!response.ok()) throw new Error("Scope discovery failed");
  const data = await response.json().catch(() => null);
  const scopes = Array.isArray(data?.scopes) ? data.scopes : data?.all_scopes;
  const owner = decodeURIComponent(new URL(response.url()).pathname.split("/").pop() ?? "");
  const previous = observations.get(page);
  if (!owner || owner !== process.env.E2E_USER_A_ID || data?.user_id !== owner || (previous && previous.owner !== owner) ||
      !Array.isArray(scopes) || !scopes.every((value: unknown) => typeof value === "string")) {
    throw new Error("Invalid scope discovery or owner changed");
  }
  observations.set(page, { owner, advertised: scopes.includes(target(page).scope) });
}

export async function unlockLive(page: Page, role: "A" | "B") {
  observations.delete(page);
  const password = process.env[`E2E_USER_${role}_VAULT_PASSPHRASE`];
  if (!password) throw new Error("Live password vault fixture required");
  const input = page.locator("#unlock-passphrase");
  await input.waitFor({ state: "visible", timeout });
  if (new URL(page.url()).origin !== new URL(process.env.PLAYWRIGHT_BASE_URL ?? "").origin) {
    throw new Error("Unexpected vault origin");
  }
  // Keep the secret out of Playwright fill steps and assertion output.
  await input.evaluate((element, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter || !(element instanceof HTMLInputElement) || element.type !== "password") {
      throw new Error("Expected password control");
    }
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }, password).catch(() => { throw new Error("Vault password entry failed"); });
  await page.getByRole("button", { name: /^Unlock( with password)?$/i }).click({ timeout });
  await input.waitFor({ state: "hidden", timeout });
}

// Opening a populated section mounts PkmDomainSharing. Its ordinary catalog
// read primes the cache before the first write. No reload or direct API probe.
export async function readLiveScope(page: Page): Promise<boolean> {
  const { domain, toggle } = target(page);
  if (!observations.has(page)) {
    const [response] = await Promise.all([
      page.waitForResponse(discovery, { timeout }),
      page.getByTestId(`memory-category-${domain}`).click({ timeout }),
    ]);
    await observe(page, response);
    if (observations.get(page)?.advertised !== false) {
      throw new Error("Dedicated live section must start private");
    }
  }
  const observation = observations.get(page);
  if (!observation) throw new Error("Missing live catalog");
  await expect(toggle).toBeVisible({ timeout });
  await expect(toggle).toBeEnabled({ timeout });
  await expect(toggle).toHaveAttribute("aria-checked", String(observation.advertised), { timeout });
  return observation.advertised;
}

// Constrain both normal writes and recovery to the pre-provisioned test section.
// Never click a second toggle blindly after an uncertain acknowledgement.
async function commit(page: Page, enabled: boolean, acknowledged: () => void) {
  const { domain, toggle } = target(page);
  const endpoint = new URL(`/api/pkm/domains/${domain}/scope-exposure`, page.url()).href;
  const guard = async (route: Route) => {
    const request = route.request();
    const body = request.method() === "POST" ? request.postDataJSON() : null;
    const change = body?.changes?.[0];
    if (body?.user_id !== process.env.E2E_USER_A_ID || body?.changes?.length !== 1 ||
        change?.scope_handle !== process.env.E2E_PKM_SCOPE_HANDLE ||
        change?.exposure_enabled !== enabled ||
        change.visibility_posture !== (enabled ? "consent_required" : "private")) {
      await route.abort();
      return;
    }
    await route.continue();
  };
  await page.route(endpoint, guard);
  try {
    const [response] = await Promise.all([
      page.waitForResponse(response => {
        if (response.request().method() !== "POST" || response.url() !== endpoint) return false;
        if (response.ok()) acknowledged();
        return true;
      }, { timeout }),
      toggle.click({ timeout }),
    ]);
    if (!response.ok() || (await response.json()).success !== true) throw new Error("Scope write refused");
    await expect(toggle).toHaveAttribute("aria-checked", String(enabled), { timeout });
  } finally {
    await page.unroute(endpoint, guard);
  }
}

export async function restorePrivateScope(page: Page) {
  const { toggle } = target(page);
  if (await toggle.getAttribute("aria-checked", { timeout }) === "true") {
    await commit(page, false, () => {});
  }
}

export async function setLiveScope(page: Page, enabled: boolean) {
  if ((await readLiveScope(page)) === enabled) throw new Error("Expected a scope transition");
  // Require a new app discovery request *started* after the successful write.
  // A stale cache hit must time out rather than being bypassed by a forced GET.
  let committed = false;
  const [request] = await Promise.all([
    page.waitForRequest(request => committed && request.method() === "GET" &&
      /^\/api\/pkm\/scopes\/[^/]+$/.test(new URL(request.url()).pathname), { timeout }),
    commit(page, enabled, () => { committed = true; }),
  ]);
  const response = await request.response();
  if (!response || !discovery(response)) throw new Error("Missing post-toggle scope discovery");
  await observe(page, response);
}

export async function lockLive(page: Page, marker: string) {
  await page.locator(".kai-bottom-nav-pill").getByRole("radio", { name: /^One(?:,|$)/ }).click();
  const draft = page.locator('[data-retained-tab-pane="chat"] [data-testid="agent-chat-composer"] textarea');
  await expect(draft).toBeVisible({ timeout });
  if (!marker || await draft.inputValue()) throw new Error("An empty synthetic chat draft is required");
  await draft.fill(marker);
  const dashboard = page.locator(".kai-bottom-nav-pill").getByRole("radio", { name: /^Dashboard(?:,|$)/ });
  await dashboard.click();
  await expect(dashboard).toHaveAttribute("aria-checked", "true");
  await expect(draft).toBeHidden();
  if (!(await draft.evaluate((node, value) => node instanceof HTMLTextAreaElement &&
    node.value === value, marker))) throw new Error("Retained chat marker missing before lock");
  // The app has no manual lock button. Use VaultProvider's explicit lock signal.
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("vault-lock-requested", { detail: { reason: "explicit" } }));
  });
  await page.locator("#unlock-passphrase").waitFor({ state: "visible", timeout });
  await expect(draft).toHaveCount(0, { timeout });
}
