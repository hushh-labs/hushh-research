import { describe, expect, it } from "vitest";

import { admit, attemptWords, canPreview, formatBytes, sentFiles, typeLabel } from "@/lib/mail/mail-attachments";

const file = (name: string, size: number, type = "") => new File([new Uint8Array(size)], name, { type });

describe("files on a reply", () => {
  it("admits what fits and names each file that does not, with the reason", () => {
    const { accepted, refused } = admit([], [file("a.pdf", 100), file("setup.exe", 10), file("empty.txt", 0), file("big.pdf", 4 * 1024 * 1024), file("b.pdf", 200)]);
    expect(accepted.map((item) => item.name)).toEqual(["a.pdf", "b.pdf"]);
    expect(refused).toEqual([
      { name: "setup.exe", reason: "Gmail does not accept this type of file." },
      { name: "empty.txt", reason: "This file is empty." },
      { name: "big.pdf", reason: "This file is larger than 3 MB." },
    ]);
  });

  it("counts what is already on the reply against the limits", () => {
    const held = Array.from({ length: 10 }, (_, index) => ({ name: `f${index}.pdf`, size: 10 }));
    expect(admit(held, [file("one-more.pdf", 10)]).refused[0]!.reason).toMatch(/up to 10 files/);
    expect(admit([{ name: "a.pdf", size: 2.5 * 1024 * 1024 }], [file("b.pdf", 1024 * 1024)]).refused[0]!.reason).toMatch(/total up to 3 MB/);
    expect(admit([{ name: "a.pdf", size: 1024 }], [file("x.pdf.js", 10)]).refused[0]!.reason).toMatch(/does not accept/);
  });

  it("names a file by kind and size in plain words", () => {
    expect(typeLabel("Plan.pdf", "application/pdf")).toBe("PDF");
    expect(typeLabel("shot.png", "image/png")).toBe("Image");
    expect(typeLabel("sheet.xlsx", "")).toBe("Spreadsheet");
    expect(typeLabel("notes.docx", "")).toBe("Document");
    expect(typeLabel("blob", "application/octet-stream")).toBe("File");
    expect([formatBytes(18), formatBytes(2048), formatBytes(3 * 1024 * 1024), formatBytes(1.5 * 1024 * 1024)]).toEqual(["18 B", "2 KB", "3 MB", "1.5 MB"]);
    expect([canPreview("application/pdf"), canPreview("image/jpeg"), canPreview("application/zip")]).toEqual([true, true, false]);
  });

  it("makes the same words with other files another send, and the same files in any order the same send", () => {
    const a = { sha256: "a".repeat(64) }, b = { sha256: "b".repeat(64) };
    expect(attemptWords("Hi", undefined)).toBe("Hi");
    expect(attemptWords("Hi", [])).toBe("Hi");
    expect(attemptWords("Hi", [a])).not.toBe(attemptWords("Hi", [b]));
    expect(attemptWords("Hi", [a])).not.toBe(attemptWords("Hi", undefined));
    expect(attemptWords("Hi", [a, b])).toBe(attemptWords("Hi", [b, a]));
    expect(sentFiles([{ name: "Plan.pdf", size: 18, ...a } as never])).toEqual([{ name: "Plan.pdf", size: 18 }]);
  });
});
