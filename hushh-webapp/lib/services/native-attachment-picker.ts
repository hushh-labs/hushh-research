// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { Capacitor } from "@capacitor/core";

import { normalizeClientMimeType } from "@/lib/agent/chat-attachments";
import { nativeCardCapture } from "@/lib/capacitor/card-scanner";
import { nativeDock } from "@/lib/capacitor/native-dock";
import { walletOperationId } from "@/lib/wallet/wallet-operation-id";

export class NativeAttachmentReadError extends Error {
  constructor() { super("Could not read the selected attachment."); this.name = "NativeAttachmentReadError"; }
}

type SelectionOptions = { reportUnreadableSelection?: boolean };
function readableSelection(files: Array<File | null>, options: SelectionOptions): File[] {
  if (options.reportUnreadableSelection && files.some(file => file === null)) throw new NativeAttachmentReadError();
  return files.filter((file): file is File => file !== null);
}

function isUserPickerCancel(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error ?? "").toLowerCase();
  return (
    message.includes("cancel") ||
    message.includes("dismiss") ||
    message.includes("no image picked") ||
    (!message.includes("user denied") && message.includes("aborted"))
  );
}

function dataUrlToFile(
  dataUrl: string,
  format: string | undefined,
  prefix: string,
): File | null {
  const match = /^data:([^;,]+)?;base64,(.+)$/i.exec(dataUrl);
  if (!match) return null;
  const ext =
    format && /^[a-z0-9]+$/i.test(format) ? format.toLowerCase() : "jpg";
  const mime = match[1] || `image/${ext === "jpg" ? "jpeg" : ext}`;
  const binary = atob(match[2] ?? "");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  const blob = new Blob([bytes], { type: mime });
  return new File([blob], `${prefix}-${Date.now()}.${ext}`, { type: mime });
}

async function localWebPathToFile(
  webPath: string,
  options: {
    name?: string;
    mimeType?: string;
    format?: string;
    prefix: string;
    index?: number;
  },
): Promise<File | null> {
  const response = await fetch(webPath);
  const isCapacitorLocalZeroStatus =
    response.status === 0 &&
    (webPath.includes("/_capacitor_") || webPath.startsWith("capacitor://") || webPath.startsWith("App://"));
  if (!response.ok && !isCapacitorLocalZeroStatus) return null;
  const blob = await response.blob();
  if (isCapacitorLocalZeroStatus && blob.size === 0) return null;
  const ext =
    options.format && /^[a-z0-9]+$/i.test(options.format)
      ? options.format.toLowerCase()
      : "jpg";
  const fallbackName =
    typeof options.index === "number"
      ? `${options.prefix}-${Date.now()}-${options.index + 1}.${ext}`
      : `${options.prefix}-${Date.now()}.${ext}`;
  const fileName = options.name?.trim() ? options.name.trim() : fallbackName;
  const mime = normalizeClientMimeType(
    options.mimeType || blob.type || `image/${ext === "jpg" ? "jpeg" : ext}`,
    fileName,
  );
  return new File([blob], fileName, { type: mime });
}

export async function captureNativeCameraPhoto(): Promise<File | null> {
  if (!Capacitor.isNativePlatform()) return null;
  // On Android, HushhCardCapturePlugin decodes full-sensor 50MP+ JPEGs off the main
  // thread with bounded inSampleSize <= 2400px + EXIF rotation + immediate temp cleanup,
  // avoiding @capacitor/camera main-thread BitmapFactory OutOfMemoryError crashes.
  if (Capacitor.getPlatform() === "android") {
    const requestId = walletOperationId();
    try {
      const captured = await nativeCardCapture.takePhoto({ requestId });
      if ("cancelled" in captured && captured.cancelled) return null;
      if (captured.dataUrl) {
        return dataUrlToFile(captured.dataUrl, "jpg", "one-camera");
      }
    } catch (error) {
      if (isUserPickerCancel(error)) return null;
      // Fall through to bounded @capacitor/camera if custom plugin isn't available
    } finally {
      void nativeCardCapture.cancel({ requestId }).catch(() => {});
    }
  }
  try {
    const { Camera: CapCamera, CameraResultType, CameraSource } = await import(
      "@capacitor/camera"
    );
    const photo = await CapCamera.getPhoto({
      quality: 86,
      width: 2048,
      height: 2048,
      correctOrientation: true,
      saveToGallery: false,
      allowEditing: false,
      resultType: CameraResultType.Uri,
      source: CameraSource.Camera,
    });
    if (photo.webPath) {
      const fromUri = await localWebPathToFile(photo.webPath, {
        format: photo.format,
        prefix: "one-camera",
      });
      if (fromUri) return fromUri;
    }
    if (photo.dataUrl) {
      return dataUrlToFile(photo.dataUrl, photo.format, "one-camera");
    }
    return null;
  } catch (error) {
    if (isUserPickerCancel(error)) return null;
    throw error;
  }
}

export async function captureNativePhotos(limit: number, options: SelectionOptions = {}): Promise<File[]> {
  if (!Capacitor.isNativePlatform()) return [];
  try {
    const { Camera: CapCamera, CameraResultType, CameraSource } = await import(
      "@capacitor/camera"
    );
    if (typeof CapCamera.pickImages === "function") {
      const result = await CapCamera.pickImages({
        quality: 86,
        width: 2048,
        height: 2048,
        correctOrientation: true,
        limit: Math.max(1, limit),
      });
      const selected = (result?.photos ?? []).slice(0, Math.max(1, limit));
      const converted = await Promise.all(
        selected.map((item, index) =>
          item.webPath
            ? localWebPathToFile(item.webPath, {
                format: item.format,
                prefix: "one-photo",
                index,
              })
            : Promise.resolve(null),
        ),
      );
      return readableSelection(converted, options);
    }
    const single = await CapCamera.getPhoto({
      quality: 86,
      width: 2048,
      height: 2048,
      correctOrientation: true,
      saveToGallery: false,
      allowEditing: false,
      resultType: CameraResultType.Uri,
      source: CameraSource.Photos,
    });
    if (single.webPath) {
      const file = await localWebPathToFile(single.webPath, {
        format: single.format,
        prefix: "one-photo",
      });
      return readableSelection([file], options);
    }
    if (single.dataUrl) {
      const file = dataUrlToFile(single.dataUrl, single.format, "one-photo");
      return readableSelection([file], options);
    }
    if (options.reportUnreadableSelection) throw new NativeAttachmentReadError();
    return [];
  } catch (error) {
    if (isUserPickerCancel(error)) return [];
    throw error;
  }
}

export async function pickNativeIosFiles(limit: number, options: SelectionOptions = {}): Promise<File[] | null> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "ios") {
    return null;
  }
  try {
    const result = await nativeDock.pickFiles({ limit: Math.max(1, limit) });
    const entries = Array.isArray(result?.files)
      ? result.files.slice(0, Math.max(1, limit))
      : [];
    if (entries.length === 0) return [];
    const converted = await Promise.all(
      entries.map((entry, index) =>
        entry.webPath
          ? localWebPathToFile(entry.webPath, {
              name: entry.name,
              mimeType: entry.mimeType,
              prefix: "one-file",
              index,
            })
          : Promise.resolve(null),
      ),
    );
    return readableSelection(converted, options);
  } catch (error) {
    if (isUserPickerCancel(error)) return [];
    return null;
  }
}
