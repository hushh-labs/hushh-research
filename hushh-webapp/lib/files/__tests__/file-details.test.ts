import { describe, expect, it } from "vitest";

import { formatFileDate, formatFileDetails, formatFileSize } from "@/lib/files/file-details";

describe("file preview details", () => {
  it("says what the file is, its size and when it last changed", () => {
    const updatedAt = new Date(2026, 11, 17, 12).getTime();
    const details = formatFileDetails({ type: "Text", size: 140, updatedAt });
    expect(details).toMatch(/^Text · 140 B · .*2026/);
    expect(details).toContain("17");
    expect(formatFileDate(updatedAt)).toContain("2026");
  });

  it("formats sizes in decimal SI units consistently with chat", () => {
    expect(formatFileSize(4_890_000)).toBe("4.9 MB");
    expect(formatFileSize(2_000_000)).toBe("2.0 MB");
    expect(formatFileSize(1_500)).toBe("2 KB");
  });

  it.each([undefined, 0, Number.NaN])("leaves the date out when it is %s", (updatedAt) => {
    expect(formatFileDetails({ type: "PDF", size: 2_000_000, updatedAt })).toBe("PDF · 2.0 MB");
    expect(formatFileDate(updatedAt)).toBeNull();
  });
});
