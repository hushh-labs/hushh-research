// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WEBAPP_ROOT = path.resolve(__dirname, "../..");

describe("Wave 3.2 live Dev QA polish contracts", () => {
  it("exempts pod/agent-chat from Next.js proxy 45s blanket timeout", () => {
    const routeSource = readFileSync(
      path.join(WEBAPP_ROOT, "app/api/one/[...path]/route.ts"),
      "utf-8",
    );
    expect(routeSource).toContain('path === "agent-chat" || path === "pod/agent-chat"');
  });

  it("wraps advisor trust metadata cleanly so No reviews yet never clips against Review button", () => {
    const discoverySource = readFileSync(
      path.join(WEBAPP_ROOT, "components/finance/advisor/advisor-discovery.tsx"),
      "utf-8",
    );
    expect(discoverySource).toMatch(
      /whitespace-normal break-words leading-snug text-\[11px\] font-medium text-foreground\/80[\s\S]{0,120}data-testid="advisor-trust-metadata"/,
    );
  });
});
