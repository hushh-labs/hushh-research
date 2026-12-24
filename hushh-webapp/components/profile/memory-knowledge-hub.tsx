"use client";

import { useContext, useEffect, useReducer, useState } from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { useAuth } from "@/hooks/use-auth";
import {
  hydrateFilesCacheFromEncryptedCache,
  peekFilesWikiOverviewCache,
} from "@/lib/files/files-cache";
import { FilesService, type WikiOverview } from "@/lib/files/service";
import { useFilesConnection } from "@/lib/files/use-files-connection";
import { ROUTES } from "@/lib/navigation/routes";
import {
  CORE_AGENT_MARKDOWN_META,
  coreAgentMarkdownIds,
  peekCoreAgentMarkdownFile,
  subscribeCoreAgentMarkdownFiles,
} from "@/lib/pkm/agent-core-markdown-files";
import { useMemoryFormat } from "@/lib/pkm/use-memory-format";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";
import { useVault } from "@/lib/vault/vault-context";

export function MemoryKnowledgeHub({
  onNavigate,
  showCoreFiles = true,
}: {
  onNavigate?: (href: string) => void;
  /** The Files home lists the core files inside its memory folder instead. */
  showCoreFiles?: boolean;
} = {}) {
  const appRouter = useContext(AppRouterContext);
  const navigateTo = (href: string) => {
    if (onNavigate) {
      onNavigate(href);
      return;
    }
    if (appRouter) {
      appRouter.push(href);
      return;
    }
    if (typeof window !== "undefined") {
      window.history.pushState(null, "", href);
    }
  };
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const { hosting } = useFilesConnection(userId ?? undefined, vaultKey, vaultOwnerToken);
  const filesAvailable = Boolean(userId && vaultKey && vaultOwnerToken && hosting);
  const memoryFormat = useMemoryFormat(userId, Boolean(vaultKey && vaultOwnerToken));
  const { pages: memoryPages } = useMemoryPages({
    userId, vaultKey, vaultOwnerToken, enabled: memoryFormat === "v2",
  });

  const [wikiOverview, setWikiOverview] = useState<WikiOverview | null>(() =>
    userId ? peekFilesWikiOverviewCache(userId) : null,
  );
  // Core files live in the Personal wiki folder; re-read their saved state on change.
  const [, refreshCoreFiles] = useReducer((tick: number) => tick + 1, 0);
  useEffect(() => {
    if (!userId) return;
    return subscribeCoreAgentMarkdownFiles(userId, refreshCoreFiles);
  }, [userId]);

  useEffect(() => {
    if (!userId || !vaultKey) {
      setWikiOverview(null);
      return;
    }
    const warm = peekFilesWikiOverviewCache(userId);
    if (warm) {
      setWikiOverview(warm);
      return;
    }
    if (typeof hydrateFilesCacheFromEncryptedCache !== "function") {
      return;
    }
    let active = true;
    void hydrateFilesCacheFromEncryptedCache(userId, vaultKey)
      .then((hydrated) => {
        if (active && hydrated.wikiOverview) {
          setWikiOverview(hydrated.wikiOverview);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [userId, vaultKey]);

  useEffect(() => {
    if (!filesAvailable || memoryFormat !== "v1") {
      return;
    }
    if (userId) {
      const warm = peekFilesWikiOverviewCache(userId);
      if (warm) setWikiOverview(warm);
    }
    const controller = new AbortController();
    void FilesService.wikiOverview(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setWikiOverview(next);
      })
      .catch(() => {
        // Keep cached summary when background refresh fails.
      });
    return () => controller.abort();
  }, [filesAvailable, memoryFormat, userId]);

  const classic = memoryFormat === "v1";
  const pageCount = classic ? (wikiOverview?.pages.length ?? 0) : memoryPages.length;
  const pendingCount = classic ? (wikiOverview?.candidateReceipts.length ?? 0) : 0;
  const savedCoreCount = coreAgentMarkdownIds(memoryFormat).filter((docId) => {
    const doc = peekCoreAgentMarkdownFile(userId, docId);
    return Boolean(doc?.persisted && !doc.isDefaultTemplate && doc.markdown.trim());
  }).length;
  const wikiSummary = [
    pageCount > 0 ? `${pageCount} ${pageCount === 1 ? "page" : "pages"}` : null,
    savedCoreCount > 0 ? `${savedCoreCount} ${savedCoreCount === 1 ? "core file" : "core files"}` : null,
    pendingCount > 0 ? `${pendingCount} to review` : null,
  ].filter(Boolean);
  // The folder always holds the core files below, so it is never described as empty.
  const wikiDescription = classic && !filesAvailable
    ? "Open your Personal wiki folder in Files."
    : wikiSummary.length > 0
      ? wikiSummary.join(" · ")
      : "Your core files are below · Open Personal wiki in Files";

  return (
    <div className="space-y-4">
      <SettingsGroup title="Wiki" separatorInset testId="memory-knowledge-wiki">
        <SettingsRow
          title="Personal wiki"
          description={wikiDescription}
          chevron
          ariaLabel="Open Personal wiki in Files"
          testId="memory-open-personal-wiki"
          onClick={() => navigateTo(`${ROUTES.ONE_FILES}?folder=personal-wiki`)}
        />
      </SettingsGroup>

      {showCoreFiles ? <SettingsGroup title="Core files" separatorInset testId="memory-knowledge-files">
        {coreAgentMarkdownIds(memoryFormat).map((docId) => {
          const meta = CORE_AGENT_MARKDOWN_META[docId];
          const warm = peekCoreAgentMarkdownFile(userId, docId);
          const testIdSuffix = docId.replace(".md", "");
          return (
            <SettingsRow
              key={docId}
              title={meta.title}
              description={warm?.updatedAt ? `${meta.subtitle} · Saved` : meta.subtitle}
              chevron
              ariaLabel={`Open ${meta.title} in Files`}
              testId={`memory-open-core-${testIdSuffix}`}
              onClick={() =>
                navigateTo(
                  `${ROUTES.ONE_FILES}?folder=personal-wiki&doc=${encodeURIComponent(docId)}`,
                )
              }
            />
          );
        })}
      </SettingsGroup> : null}
    </div>
  );
}
