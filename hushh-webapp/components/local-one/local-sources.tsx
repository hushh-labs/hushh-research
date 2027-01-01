// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { Globe } from "@/components/icons";
import { WEB_SEARCH_NAMES } from "@/lib/desktop/web-search";
import type { WebSearchRecord } from "@/lib/desktop/web-search";

const site = (url: string) => new URL(url).hostname.replace(/^www\./, "");

/** What One searched for, where, and what it read. Links open in the browser. */
export function LocalSources({ searches }: { searches: WebSearchRecord[] }) {
  return (
    <ul aria-label="Web searches" className="space-y-2 text-sm text-muted-foreground">
      {searches.map(({ service, query, results }, index) => (
        <li key={index} className="flex gap-2">
          <Globe aria-hidden className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <p>
              Searched {WEB_SEARCH_NAMES[service]} for “{query}”
            </p>
            {results.map(({ title, url }) => (
              <a
                key={url}
                href={url}
                target="_blank"
                rel="noreferrer"
                className="block hover:text-foreground hover:underline"
              >
                {title} · {site(url)}
              </a>
            ))}
          </div>
        </li>
      ))}
    </ul>
  );
}
