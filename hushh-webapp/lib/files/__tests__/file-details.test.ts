import { describe, expect, it } from "vitest";

import { formatFileDetails } from "@/lib/files/file-details";

describe("file preview details", () => {
  it("says what the file is, its size and when it last changed", () => {
    const updatedAt = new Date(2026, 11, 17, 12).getTime();
    const details = formatFileDetails({ type: "Text", size: 140, updatedAt });
    expect(details).toMatch(/^Text · 140 B · .*2026/);
    expect(details).toContain("17");
  });

  it.each([undefined, 0, Number.NaN])("leaves the date out when it is %s", (updatedAt) => {
    expect(formatFileDetails({ type: "PDF", size: 2_097_152, updatedAt })).toBe("PDF · 2.0 MB");
  });
});
