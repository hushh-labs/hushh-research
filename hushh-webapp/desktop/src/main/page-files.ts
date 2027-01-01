// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";

// The export has one page for all people and one for all clients; the page reads who from its address.
const SHARED_PAGES: [RegExp, string][] = [
  [/^\/people\/[^/]+/, "/people/00000000-0000-4000-8000-000000000001"],
  [
    /^\/ria\/clients\/[^/]+\/accounts\/[^/]+/,
    "/ria/clients/native-audit-fixture/accounts/acct_demo_taxable_main",
  ],
  [
    /^\/ria\/clients\/[^/]+\/requests\/[^/]+/,
    "/ria/clients/native-audit-fixture/requests/request_demo_kai_specialized_bundle",
  ],
  [/^\/ria\/clients\/(?!(?:index|__next)[^/]*\.txt$)[^/]+/, "/ria/clients/native-audit-fixture"],
];

function sharedPage(pathname: string) {
  const shared = SHARED_PAGES.find(([address]) => address.test(pathname));
  return shared ? pathname.replace(...shared) : pathname;
}

/** The file in the static export that answers an address, or null for one outside it. */
export function pageFile(root: string, address: string) {
  let pathname: string;
  try {
    pathname = decodeURIComponent(sharedPage(new URL(address).pathname));
  } catch {
    return null;
  }
  if (pathname.includes("\0") || pathname.includes("\\")) return null;
  const file = path.join(root, pathname, path.extname(pathname) ? "" : "index.html");
  return file.startsWith(root + path.sep) ? file : null;
}
