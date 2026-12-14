import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Capacitor } from "@capacitor/core";
import { captureNativePhotos, pickNativeIosFiles, NativeAttachmentReadError } from "@/lib/services/native-attachment-picker";

const mocks = vi.hoisted(() => ({ photos: vi.fn(), photo: vi.fn(), files: vi.fn(), legacyPhoto: false }));
vi.mock("@/lib/capacitor/card-scanner", () => ({ nativeCardCapture: {} }));
vi.mock("@/lib/capacitor/native-dock", () => ({ nativeDock: { pickFiles: mocks.files } }));
vi.mock("@capacitor/camera", () => ({
  Camera: {
    get pickImages() { return mocks.legacyPhoto ? undefined : mocks.photos; },
    getPhoto: mocks.photo,
  },
  CameraSource: { Photos: "PHOTOS" },
  CameraResultType: { Uri: "uri" },
}));

describe("Native attachment selection results", () => {
  beforeEach(() => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
    mocks.legacyPhoto = false;
    mocks.photos.mockReset().mockResolvedValue({ photos: [{ webPath: "capacitor://localhost/photo.png", format: "png" }] });
    mocks.photo.mockReset().mockResolvedValue({ webPath: "capacitor://localhost/photo.png", format: "png" });
    mocks.files.mockReset().mockResolvedValue({ files: [{ webPath: "capacitor://localhost/report.pdf", name: "report.pdf", mimeType: "application/pdf" }] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each([false, true])("reports unreadable chosen Photos with legacy=%s only when the caller opts in", async legacy => {
    mocks.legacyPhoto = legacy;
    expect(await captureNativePhotos(1)).toEqual([]);
    await expect(captureNativePhotos(1, { reportUnreadableSelection: true })).rejects.toBeInstanceOf(NativeAttachmentReadError);
  });

  it("reports unreadable chosen Files separately from cancellation only when the caller opts in", async () => {
    expect(await pickNativeIosFiles(1)).toEqual([]);
    expect(await pickNativeIosFiles(1, { reportUnreadableSelection: true })).toBeNull();
  });

  it.each(["photos", "files"] as const)("keeps a real user cancellation unchanged for %s", async kind => {
    mocks[kind].mockRejectedValueOnce(new Error("User cancelled"));
    const result = kind === "photos"
      ? await captureNativePhotos(1, { reportUnreadableSelection: true })
      : await pickNativeIosFiles(1, { reportUnreadableSelection: true });
    expect(result).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns a readable chosen file without changing its name, bytes or MIME", async () => {
    const blob = new Blob(["readable"], { type: "application/pdf" });
    vi.mocked(fetch).mockResolvedValue({ ok: true, blob: async () => blob } as Response);
    const result = await pickNativeIosFiles(1, { reportUnreadableSelection: true });
    expect(result).toHaveLength(1);
    expect(result![0]).toMatchObject({ name: "report.pdf", type: "application/pdf", size: blob.size });
  });
});

