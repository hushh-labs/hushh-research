// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { Capacitor } from "@capacitor/core";

import { normalizeClientMimeType } from "@/lib/agent/chat-attachments";
import { nativeDock } from "@/lib/capacitor/native-dock";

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
  if (!response.ok) return null;
  const blob = await response.blob();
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
  try {
    const { Camera: CapCamera, CameraResultType, CameraSource } = await import(
      "@capacitor/camera"
    );
    const photo = await CapCamera.getPhoto({
      quality: 86,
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

export async function captureNativePhotos(limit: number): Promise<File[]> {
  if (!Capacitor.isNativePlatform()) return [];
  try {
    const { Camera: CapCamera, CameraResultType, CameraSource } = await import(
      "@capacitor/camera"
    );
    if (typeof CapCamera.pickImages === "function") {
      const result = await CapCamera.pickImages({
        quality: 86,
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
      return converted.filter((file): file is File => file !== null);
    }
    const single = await CapCamera.getPhoto({
      quality: 86,
      allowEditing: false,
      resultType: CameraResultType.Uri,
      source: CameraSource.Photos,
    });
    if (single.webPath) {
      const file = await localWebPathToFile(single.webPath, {
        format: single.format,
        prefix: "one-photo",
      });
      return file ? [file] : [];
    }
    if (single.dataUrl) {
      const file = dataUrlToFile(single.dataUrl, single.format, "one-photo");
      return file ? [file] : [];
    }
    return [];
  } catch (error) {
    if (isUserPickerCancel(error)) return [];
    throw error;
  }
}

export async function pickNativeIosFiles(limit: number): Promise<File[] | null> {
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
    return converted.filter((file): file is File => file !== null);
  } catch (error) {
    if (isUserPickerCancel(error)) return [];
    return null;
  }
}
