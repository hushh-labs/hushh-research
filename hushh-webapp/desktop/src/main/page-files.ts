// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";

/** The file in the static export that answers an address, or null for one outside it. */
export function pageFile(root: string, address: string) {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(address).pathname);
  } catch {
    return null;
  }
  if (pathname.includes("\0") || pathname.includes("\\")) return null;
  const file = path.join(root, pathname, path.extname(pathname) ? "" : "index.html");
  return file.startsWith(root + path.sep) ? file : null;
}
