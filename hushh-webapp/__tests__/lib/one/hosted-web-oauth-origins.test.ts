import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  HOSTED_WEB_OAUTH_ORIGINS,
  isHostedWebOAuthOrigin,
} from "@/lib/one/hosted-web-oauth-origins";

describe("Hosted Google Web OAuth origin parity", () => {
  it("matches deploy/google-oauth-web-origins.json and covers all canonical environments and domains", () => {
    const registryPath = join(process.cwd(), "..", "deploy", "google-oauth-web-origins.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf8")) as {
      hosted_web_oauth_origins: string[];
      clients: Record<string, { required_javascript_origins?: string[] }>;
    };

    const registrySet = new Set(registry.hosted_web_oauth_origins);
    expect(HOSTED_WEB_OAUTH_ORIGINS).toEqual(registrySet);

    for (const prefix of ["one.", "stage.one.", "uat.one.", "dev.one."]) {
      for (const domain of ["hussh.si", "hushh.si", "hussh.ai", "hushh.ai"]) {
        expect(isHostedWebOAuthOrigin(`https://${prefix}${domain}`)).toBe(true);
      }
    }

    expect(isHostedWebOAuthOrigin("http://stage.one.hussh.ai")).toBe(false);
    expect(isHostedWebOAuthOrigin("https://evil.example.com")).toBe(false);
  });
});
