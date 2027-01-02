import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// Page clients are not under test; the build-time path lists are.
vi.mock("@/app/r/[slug]/page-client", () => ({ default: () => null }));
vi.mock("@/app/c/[token]/page-client", () => ({ default: () => null }));
vi.mock("@/app/email/unsubscribe/[token]/page-client", () => ({ default: () => null }));
vi.mock("@/app/one/location/invite/[token]/page-client", () => ({ default: () => null }));
vi.mock("@/app/one/location/request/[token]/page-client", () => ({ default: () => null }));
vi.mock("@/app/one/location/view/[token]/page-client", () => ({ default: () => null }));
vi.mock("@/app/ria/clients/[userId]/page-client", () => ({ default: () => null }));
vi.mock("@/app/ria/clients/[userId]/accounts/[accountId]/page-client", () => ({ default: () => null }));
vi.mock("@/app/ria/clients/[userId]/requests/[requestId]/page-client", () => ({ default: () => null }));
vi.mock("@/components/connections/person-profile-page", () => ({ PersonProfilePage: () => null }));
vi.mock("@/components/research/blog-post-view", () => ({ BlogPostView: () => null }));
vi.mock("@/app/one/connected-systems/[systemId]/connected-system-detail-client", () => ({
  ConnectedSystemDetailClient: () => null,
}));
vi.mock("@/app/one/setup/[capability]/one-onboarding-capability-client", () => ({
  OneOnboardingCapabilityClient: () => null,
}));

import { proxy } from "@/proxy";

const appDir = path.resolve(process.cwd(), "app");
const pages = readdirSync(appDir, { recursive: true, encoding: "utf8" })
  .filter((file) => path.basename(file) === "page.tsx")
  .filter((file) => readFileSync(path.join(appDir, file), "utf8").includes("generateStaticParams"));

afterEach(() => vi.unstubAllEnvs());

describe("pages that read the request nonce through the root layout", () => {
  it("finds the public link pages", () => {
    expect(pages).toEqual(
      expect.arrayContaining(["people/[personRef]/page.tsx", "r/[slug]/page.tsx", "c/[token]/page.tsx"]),
    );
  });

  it.each(pages)("%s gives each build at least one path to render", async (file) => {
    const page = await import(/* @vite-ignore */ path.join(appDir, file));
    for (const native of ["false", "true"]) {
      vi.stubEnv("CAPACITOR_BUILD", native);
      expect((await page.generateStaticParams()).length).toBeGreaterThan(0);
    }
  });

  it("hands the page the same nonce its policy names, including addresses with a dot", () => {
    for (const address of ["/people/person-1", "/people/jane.doe"]) {
      const response = proxy(new NextRequest(`https://one.hussh.ai${address}`));
      const nonce = response.headers.get("x-middleware-request-x-nonce");
      expect(nonce).toBeTruthy();
      expect(response.headers.get("content-security-policy")).toContain(`'nonce-${nonce}'`);
    }
  });
});
