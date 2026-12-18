import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/pkm/markdown-memory", () => ({ loadMarkdownMemory: vi.fn() }));
vi.mock("@/lib/utils/native-download", () => ({ downloadFileBlob: vi.fn() }));

import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { loadMarkdownMemory } from "@/lib/pkm/markdown-memory";
import { MemoryExportUnavailableError, PkmExportService } from "@/lib/services/pkm-export-service";
import { downloadFileBlob } from "@/lib/utils/native-download";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const load = vi.mocked(loadMarkdownMemory);
const download = vi.mocked(downloadFileBlob);
const UNLOCKED = { userId: "owner-1", vaultKey: "vault-key", vaultOwnerToken: "vault-owner-token" };
type Memory = Awaited<ReturnType<typeof loadMarkdownMemory>>;
const memory = (markdown: string) => ({ markdown }) as Memory;

beforeEach(() => {
  vi.clearAllMocks();
  publishValidatedAuthSessionOwner(UNLOCKED.userId);
  load.mockResolvedValue(memory("## Facts\n- Lives in Pune\n"));
  download.mockResolvedValue(true);
});

describe("downloadMemoryExport", () => {
  it("saves exactly memory.md and reads nothing else", async () => {
    await expect(PkmExportService.downloadMemoryExport(UNLOCKED)).resolves.toEqual({
      saved: true, empty: false, filename: "memory.md",
    });
    expect(load).toHaveBeenCalledTimes(1);
    const [content, filename] = download.mock.calls[0]!;
    const text = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsText(content);
    });
    expect(text).toBe("## Facts\n- Lives in Pune\n");
    expect(content.type).toContain("text/markdown");
    expect(filename).toBe("memory.md");
  });

  it("says so instead of saving an empty file", async () => {
    load.mockResolvedValueOnce(memory(""));
    await expect(PkmExportService.downloadMemoryExport(UNLOCKED)).resolves.toMatchObject({ saved: false, empty: true });
    expect(download).not.toHaveBeenCalled();
  });

  it("refuses while the vault is locked", async () => {
    await expect(PkmExportService.downloadMemoryExport({ ...UNLOCKED, vaultKey: "" }))
      .rejects.toBeInstanceOf(MemoryExportUnavailableError);
    expect(load).not.toHaveBeenCalled();
  });

  it.each(["owner", "vault"] as const)("does not hand plaintext to a file destination after %s replacement", async (replacement) => {
    let finish!: (value: Memory) => void;
    load.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const rejected = expect(PkmExportService.downloadMemoryExport(UNLOCKED)).rejects.toMatchObject({ name: "AbortError" });
    if (replacement === "owner") publishValidatedAuthSessionOwner("another-owner");
    else advanceVaultSessionEpoch();
    finish(memory("- private"));
    await rejected;
    expect(download).not.toHaveBeenCalled();
  });

  it("reports not-saved when the share sheet is dismissed", async () => {
    download.mockResolvedValueOnce(false);
    await expect(PkmExportService.downloadMemoryExport(UNLOCKED)).resolves.toMatchObject({ saved: false, empty: false });
  });
});
