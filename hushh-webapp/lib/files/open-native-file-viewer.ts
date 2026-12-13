// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { Capacitor } from "@capacitor/core";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function safeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "attachment";
}

/**
 * Opens bytes in the native iOS/Android system viewer / Share sheet when on
 * Capacitor, or triggers a clean browser download fallback on Web.
 */
export async function openBytesInSystemViewer(input: {
  bytes: Uint8Array;
  fileName: string;
  mimeType?: string | null;
}): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    const [{ Filesystem, Directory }, { Share }] = await Promise.all([
      import("@capacitor/filesystem"),
      import("@capacitor/share"),
    ]);
    const path = `hussh-preview/${Date.now()}-${safeFileName(input.fileName)}`;
    const written = await Filesystem.writeFile({
      path,
      data: bytesToBase64(input.bytes),
      directory: Directory.Cache,
      recursive: true,
    });
    await Share.share({
      title: input.fileName,
      files: [written.uri],
      dialogTitle: `Open ${input.fileName}`,
    });
    return;
  }

  const copy = new Uint8Array(input.bytes.byteLength);
  copy.set(input.bytes);
  const blob = new Blob([copy], {
    type: input.mimeType || "application/octet-stream",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = input.fileName || "attachment";
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
