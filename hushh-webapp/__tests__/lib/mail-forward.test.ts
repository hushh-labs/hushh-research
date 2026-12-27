import { describe, expect, it, vi } from "vitest";

import { forwardOf } from "@/lib/mail/mail-forward";

describe("a forwarded email", () => {
  it("fits with its header lines, however many people it went to", async () => {
    const to = Array.from({ length: 200 }, (_, at) => `person${at}@example.test`).join(", ");
    const found = await forwardOf(
      { account: "a", connection: "c", address: "me@example.test" },
      { source: "ms1.one", subject: "Plans", sender: "Ada <ada@example.test>", received_at: "2026-12-01T10:00:00Z", to, body: "word ".repeat(4000), body_truncated: false, files: [] } as never,
      { document: vi.fn() } as never, new AbortController().signal,
    );
    expect(found.quote!.length).toBeLessThanOrEqual(10_000);
    expect(found.quote).toContain("word word");
    expect(JSON.stringify(found)).toMatch(/too long/i);
  });
});
