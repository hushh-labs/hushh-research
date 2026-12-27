"use client";

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { AgentMarkdown } from "@/components/agent/agent-markdown";
import {
  extractLeadingTldr,
  filterNonDuplicateWikiClaims,
} from "@/lib/files/wiki/canonical-autowriter";
import { NativeFeatureBack, NativeFeaturePage } from "@/components/app-ui/native-feature-page";
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  FileText,
  Loader2,
  Search,
  X,
} from "@/components/icons";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { formatFileDetails } from "@/lib/files/file-details";
import { Textarea } from "@/components/ui/textarea";
import { useIsMobile } from "@/hooks/use-mobile";
import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import type { FileEntry, WikiPageDetail } from "@/lib/files/service";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { cn } from "@/lib/utils";
import { copyToClipboard } from "@/lib/utils/clipboard";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { isEditableTextFilename } from "@/lib/files/use-file-text-save";

export type MarkdownSheetMode = "preview" | "source" | "edit";

export type FilesMarkdownDocumentTarget =
  | {
      kind: "core";
      /** A core file, or any page of the single memory.md such as `career.md`. */
      docId: string;
      /** Opens Source at this line (a search match). */
      focusLine?: number;
      title: string;
      subtitle: string;
      markdown: string;
      persisted: boolean;
      updatedAt: string | null;
      storedMarkdown: string;
      isDefaultTemplate: boolean;
      /** Pages this one links to as `[[slug]]`. */
      linkedPages?: readonly { slug: string; title: string }[];
    }
  | {
      kind: "wiki";
      page: WikiPageDetail;
    }
  | {
      kind: "file";
      entry: FileEntry;
      text: string;
    };

function sanitizeDownloadFilename(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "document.md";
}

function formatLineAndWordSummary(text: string): string {
  const trimmed = text.trim();
  const lines = text ? text.split(/\r\n|\r|\n/).length : 0;
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  return `${lines} ${lines === 1 ? "line" : "lines"} · ${words} ${words === 1 ? "word" : "words"}`;
}

function isMarkdownLikeFilename(name: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(name);
}

/** Strips raw Markdown syntax tokens when rendering concise fact summaries. */
function formatPlainFactText(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)\*([^*]+)\*(?=\s|$|[.,;:])/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** Avoids repeating a clipped summary blockquote when the body already opens with the same text. */
function isSummaryDuplicateOfBody(summary: string, body: string): boolean {
  const cleanSummary = formatPlainFactText(summary).toLowerCase();
  const cleanBody = formatPlainFactText(body.replace(/^[-*•]\s+/gm, "")).toLowerCase();
  if (!cleanSummary || !cleanBody) return false;
  const probeLength = Math.min(cleanSummary.length, 48);
  if (probeLength < 24) return cleanBody.startsWith(cleanSummary);
  return cleanBody.startsWith(cleanSummary.slice(0, probeLength));
}

export function FilesMarkdownDocumentSheet({
  open,
  target,
  busy = false,
  initialMode = "preview",
  onClose,
  onSaveCore,
  onSaveWiki,
  onForgetWikiClaim,
  onSaveFile,
  onOpenPage,
}: {
  open: boolean;
  target: FilesMarkdownDocumentTarget | null;
  busy?: boolean;
  initialMode?: MarkdownSheetMode;
  onClose: () => void;
  onSaveCore?: (params: {
    docId: string;
    markdown: string;
    expectedStoredMarkdown: string;
    expectedPersisted: boolean;
  }) => Promise<boolean>;
  onSaveWiki?: (params: {
    pageId: string;
    expectedRevision: number;
    title: string;
    tldr: string;
    body: string;
  }) => Promise<boolean>;
  onForgetWikiClaim?: (params: { pageId: string; claimId: string; statement: string }) => Promise<void>;
  /** Present only where the library can save text (owner's own agent). */
  onSaveFile?: (params: { entry: FileEntry; text: string }) => Promise<boolean>;
  onOpenPage?: (slug: string) => void;
}) {
  const linkedPages = target?.kind === "core" ? target.linkedPages ?? [] : [];
  useInterfaceRevision();
  const isMobile = useIsMobile();
  const nativePage = customNativePresentationEnabled();
  const owner = snapshotValidatedAuthSessionOwner();

  const editable =
    target?.kind === "core" ||
    target?.kind === "wiki" ||
    (target?.kind === "file" && Boolean(onSaveFile) && isEditableTextFilename(target.entry.name));
  const focusLine = target?.kind === "core" ? target.focusLine : undefined;
  const targetKey = target
    ? target.kind === "core"
      ? `core:${target.docId}:${target.updatedAt ?? ""}:${focusLine ?? ""}`
      : target.kind === "wiki"
        ? `wiki:${target.page.pageId}:${target.page.revision}`
        : `file:${target.entry.id}:${target.entry.revision}`
    : "empty";

  const [mode, setMode] = useState<MarkdownSheetMode>(initialMode);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftSummary, setDraftSummary] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [findQuery, setFindQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");
  const [showFindBar, setShowFindBar] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [forgetTarget, setForgetTarget] = useState<{
    pageId: string;
    claimId: string;
    statement: string;
  } | null>(null);

  const bodyTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!target) return;
    setMode(focusLine ? "source" : editable ? initialMode : "preview");
    setSourceFilter("");
    setFindQuery("");
    setReplaceQuery("");
    setShowFindBar(false);
    setConfirmDiscardOpen(false);
    setForgetTarget(null);
    if (target.kind === "core") {
      setDraftTitle(target.title);
      setDraftSummary(target.subtitle);
      setDraftBody(target.markdown);
    } else if (target.kind === "wiki") {
      setDraftTitle(target.page.title);
      setDraftSummary(target.page.tldr);
      setDraftBody(target.page.body);
    } else {
      setDraftTitle(target.entry.name);
      setDraftSummary("");
      setDraftBody(target.text);
    }
  }, [targetKey, open, editable, initialMode, target, focusLine]);

  const dirty = useMemo(() => {
    if (!target) return false;
    if (target.kind === "core") {
      return draftBody !== target.markdown;
    }
    if (target.kind === "wiki") {
      return (
        draftTitle !== target.page.title ||
        draftSummary !== target.page.tldr ||
        draftBody !== target.page.body
      );
    }
    return draftBody !== target.text;
  }, [target, draftTitle, draftSummary, draftBody]);

  const requestClose = useCallback(() => {
    if (saving || busy) return;
    if (dirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    onClose();
  }, [saving, busy, dirty, onClose]);

  useBackLayer(
    ROUTES.ONE_FILES,
    open && target !== null && !nativePage ? 3 : 0,
    () => {
      if (saving || busy) return true;
      requestClose();
      return true;
    },
  );

  const fullMarkdownForPreview = useMemo(() => {
    if (!target) return "";
    if (target.kind === "wiki") {
      const parts: string[] = [];
      if (draftTitle.trim()) parts.push(`# ${draftTitle.trim()}`);
      if (draftBody.trim()) parts.push(draftBody.trim());
      return parts.join("\n\n");
    }
    return draftBody;
  }, [target, draftTitle, draftBody]);

  const sourceLines = useMemo(() => {
    const raw =
      target?.kind === "wiki" ? fullMarkdownForPreview : draftBody;
    const all = raw.split(/\r\n|\r|\n/);
    const needle = sourceFilter.trim().toLowerCase();
    return all
      .map((line, index) => ({ number: index + 1, line }))
      .filter((item) => !needle || item.line.toLowerCase().includes(needle));
  }, [target, fullMarkdownForPreview, draftBody, sourceFilter]);

  const filenameForDownload = useMemo(() => {
    if (!target) return "document.md";
    if (target.kind === "core") return target.docId;
    if (target.kind === "file") return sanitizeDownloadFilename(target.entry.name);
    return sanitizeDownloadFilename(`${draftTitle || target.page.pageId}.md`);
  }, [target, draftTitle]);

  const handleSave = useCallback(async () => {
    if (!target || saving || busy || !editable) return;
    setSaving(true);
    try {
      let ok = false;
      if (target.kind === "core" && onSaveCore) {
        ok = await onSaveCore({
          docId: target.docId,
          markdown: draftBody,
          expectedStoredMarkdown: target.storedMarkdown,
          expectedPersisted: target.persisted,
        });
      } else if (target.kind === "wiki" && onSaveWiki) {
        if (!draftTitle.trim()) {
          morphyToast.error("Note title cannot be empty.");
          return;
        }
        ok = await onSaveWiki({
          pageId: target.page.pageId,
          expectedRevision: target.page.revision,
          title: draftTitle,
          tldr: draftSummary,
          body: draftBody,
        });
      } else if (target.kind === "file" && onSaveFile) {
        ok = await onSaveFile({ entry: target.entry, text: draftBody });
      }
      if (ok) {
        setMode("preview");
      }
    } finally {
      setSaving(false);
    }
  }, [target, saving, busy, editable, onSaveCore, onSaveWiki, onSaveFile, draftBody, draftTitle, draftSummary]);

  const handleCopy = useCallback(async () => {
    const content = target?.kind === "wiki" ? fullMarkdownForPreview : draftBody;
    const copiedOk = await copyToClipboard(content);
    if (copiedOk) {
      setCopied(true);
      morphyToast.success("Copied to clipboard");
      setTimeout(() => setCopied(false), 1800);
    }
  }, [target, fullMarkdownForPreview, draftBody]);

  const handleDownload = useCallback(() => {
    const content = target?.kind === "wiki" ? fullMarkdownForPreview : draftBody;
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filenameForDownload;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [target, fullMarkdownForPreview, draftBody, filenameForDownload]);

  const handleReplaceAll = useCallback(() => {
    if (!findQuery) return;
    const escaped = findQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "gi");
    const next = draftBody.replace(regex, replaceQuery);
    if (next !== draftBody) {
      setDraftBody(next);
      morphyToast.success("Replaced matching text");
    } else {
      morphyToast.info("No matches found");
    }
  }, [findQuery, replaceQuery, draftBody]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s" && editable && mode === "edit") {
        event.preventDefault();
        void handleSave();
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        if (mode === "edit") {
          event.preventDefault();
          setShowFindBar((prev) => !prev);
        }
      }
    },
    [editable, mode, handleSave],
  );

  const headerTitle =
    target?.kind === "core"
      ? target.title
      : target?.kind === "wiki"
        ? draftTitle.trim() || "Personal wiki note"
        : target?.entry.name ?? "Document";

  const headerSubtitle =
    target?.kind === "core"
      ? `${target.subtitle}${target.isDefaultTemplate ? " · Default template" : ""}`
      : target?.kind === "wiki"
        ? target.page.statusAsOf
          ? `Personal wiki · Updated ${target.page.statusAsOf}`
          : "Personal wiki note"
        : target
          ? formatFileDetails({
              type: isMarkdownLikeFilename(target.entry.name) ? "Markdown" : "Text",
              size: target.entry.size,
              updatedAt: target.entry.updatedAt,
            })
          : "";

  const activeClaims =
    target?.kind === "wiki"
      ? target.page.claims.filter((claim) => claim.status === "active")
      : [];

  const renderBody = () => {
    if (!target) return null;

    const isFileNonMarkdown =
      target.kind === "file" && !isMarkdownLikeFilename(target.entry.name);

    return (
      <div data-one-type-scale="16-14-12" className="flex min-h-0 flex-1 flex-col" onKeyDown={handleKeyDown}>
        <div className="shrink-0 space-y-2.5 border-b border-[color:var(--agent-md-rule)] px-4 pb-3 pt-3.5 sm:px-5 sm:pt-4">
          {/* Row 1: Full readable document title + single close action (zero duplicate X). */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              {nativePage ? (
                <NativeFeatureBack
                  owner={owner?.userId ?? null}
                  context="files-markdown-document"
                  layer="profile-pane"
                  label="Close document"
                  onBack={requestClose}
                />
              ) : null}
              <span
                className="mt-0.5 flex size-11 shrink-0 items-center justify-center rounded-[10px] bg-foreground/[0.05] text-muted-foreground"
                aria-hidden="true"
              >
                <FileText className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p
                  data-one-type-role="title"
                  className="line-clamp-2 text-xl font-semibold leading-7 tracking-[-0.015em] text-foreground [--one-type-title-size:20px] [--one-type-title-line:28px]"
                >
                  {headerTitle}
                </p>
                <p
                  data-one-type-role="caption"
                  className="mt-0.5 truncate text-one-caption leading-4 text-muted-foreground"
                >
                  {headerSubtitle}
                </p>
              </div>
            </div>

            {!nativePage ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-touch"
                aria-label="Close document"
                onClick={requestClose}
                className="-mr-1.5 -mt-1 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              >
                <X className="size-4" />
              </Button>
            ) : null}
          </div>

          {/* Row 2: Clean segmented view switcher + Copy / Download utility actions. */}
          <div className="flex items-center justify-between gap-2">
            <SegmentedTabs
              value={mode}
              onValueChange={(next) => setMode(next as typeof mode)}
              variant="subordinate"
              ariaLabel="Document view mode"
              className="w-auto min-w-[180px]"
              options={[
                { value: "preview", label: "Preview" },
                { value: "source", label: "Source" },
                ...(editable ? [{ value: "edit", label: "Edit" }] : []),
              ]}
            />

            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-touch"
                aria-label={copied ? "Copied" : "Copy markdown"}
                onClick={() => void handleCopy()}
                className="rounded-full text-muted-foreground hover:text-foreground"
              >
                {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-touch"
                aria-label={`Download ${filenameForDownload}`}
                onClick={handleDownload}
                className="rounded-full text-muted-foreground hover:text-foreground"
              >
                <Download className="size-4" />
              </Button>
            </div>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5 sm:py-5">
          {mode === "preview" ? (
            <div className="space-y-4">
              {(() => {
                const tldrText =
                  target.kind === "wiki"
                    ? extractLeadingTldr(draftSummary, draftBody)
                    : null;
                return tldrText && !isSummaryDuplicateOfBody(tldrText, draftBody) ? (
                  <div
                    data-testid="files-md-tldr-card"
                    className="rounded-2xl border border-[color:var(--app-accent)]/20 bg-[color:var(--app-accent-tint)]/55 px-3.5 py-2.5 text-[13px] leading-[1.5] text-foreground"
                  >
                    <span className="mr-1.5 text-[10.5px] font-bold uppercase tracking-[0.06em] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
                      TLDR
                    </span>
                    <span>{tldrText}</span>
                  </div>
                ) : null;
              })()}
              {isFileNonMarkdown ? (
                <pre className="whitespace-pre-wrap break-words rounded-xl bg-[color:var(--agent-md-well)] p-4 font-mono text-xs leading-relaxed">
                  {draftBody}
                </pre>
              ) : fullMarkdownForPreview.trim() ? (
                <AgentMarkdown className="text-[14.5px] leading-[1.65]" text={target.kind !== "core" ? fullMarkdownForPreview
                  : fullMarkdownForPreview.replace(/\[\[([a-z0-9][a-z0-9-]{0,63})\]\]/g, (_, slug: string) =>
                      linkedPages.find((page) => page.slug === slug)?.title ?? slug.replace(/-/g, " "))} />
              ) : (
                <p className="text-sm text-muted-foreground">This document is empty.</p>
              )}
              {linkedPages.length && onOpenPage ? (
                <nav aria-label="Related pages" className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-muted-foreground">Related pages</span>
                  {linkedPages.map((page) => (
                    <Button key={page.slug} type="button" variant="outline" size="compact" disabled={saving || busy || dirty}
                      onClick={() => onOpenPage(page.slug)}>
                      {page.title}
                    </Button>
                  ))}
                </nav>
              ) : null}

              {(() => {
                if (target.kind !== "wiki" || activeClaims.length === 0) {
                  return null;
                }
                const distinctIds = new Set(
                  filterNonDuplicateWikiClaims(
                    activeClaims,
                    draftBody,
                    formatPlainFactText,
                  ).map((claim) => claim.claimId),
                );
                return (
                <details
                  data-testid="wiki-saved-facts-disclosure"
                  className="group rounded-2xl border border-[color:var(--app-card-border-standard)] bg-foreground/[0.02] transition-colors"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-2.5 text-[12.5px] font-medium text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <span className="flex items-center gap-2">
                      <span>Sources &amp; memory controls</span>
                      <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-foreground/80">
                        {activeClaims.length}
                      </span>
                    </span>
                    <ChevronDown
                      className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-180"
                      aria-hidden="true"
                    />
                  </summary>
                  <div className="divide-y divide-[color:var(--app-separator)] border-t border-[color:var(--app-separator)]">
                    {activeClaims.map((claim) => {
                      const cleanStatement = formatPlainFactText(claim.statement);
                      const showStatement = distinctIds.has(claim.claimId);
                      return (
                        <div
                          key={claim.claimId}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                        >
                          <div className="min-w-0 flex-1">
                            {showStatement ? (
                              <p className="line-clamp-2 text-[13px] font-medium leading-[18px] text-foreground">
                                {cleanStatement}
                              </p>
                            ) : null}
                            <p className={cn("truncate text-[11.5px] leading-4 text-muted-foreground", showStatement && "mt-0.5")}>
                              {claim.origins.length > 0
                                ? `From ${claim.origins.join(", ")}`
                                : `Recorded ${claim.observedAt}`}
                            </p>
                          </div>
                          {onForgetWikiClaim ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="compact"
                              disabled={saving || busy}
                              aria-label={`Forget ${claim.statement}`}
                              className="h-7 shrink-0 rounded-full px-2.5 text-[12px] font-medium text-muted-foreground hover:text-destructive"
                              onClick={() =>
                                setForgetTarget({
                                  pageId: target.page.pageId,
                                  claimId: claim.claimId,
                                  statement: cleanStatement,
                                })
                              }
                            >
                              Forget
                            </Button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </details>
                );
              })()}
            </div>
          ) : mode === "source" ? (
            <div className="space-y-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={sourceFilter}
                  onChange={(event) => setSourceFilter(event.target.value)}
                  placeholder="Filter lines…"
                  aria-label="Filter source lines"
                  className="pl-9"
                />
              </div>
              <div className="overflow-x-auto rounded-xl border border-[color:var(--agent-md-rule)] bg-[color:var(--agent-md-well)] p-3 font-mono text-xs leading-5">
                {sourceLines.length === 0 ? (
                  <p className="py-2 text-muted-foreground">No matching lines.</p>
                ) : (
                  sourceLines.map((row) => (
                    <div
                      key={row.number}
                      ref={row.number === focusLine
                        ? (node) => node?.scrollIntoView?.({ block: "center" })
                        : undefined}
                      data-focus-line={row.number === focusLine ? "true" : undefined}
                      className={cn("grid grid-cols-[2.5rem_1fr] gap-3",
                        row.number === focusLine && "rounded bg-[color:var(--app-accent-tint)]")}
                    >
                      <span className="select-none text-right text-muted-foreground/60 tabular-nums">
                        {row.number}
                      </span>
                      <span className="whitespace-pre-wrap break-words">{row.line || " "}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : (
            <form
              className="flex min-h-full flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSave();
              }}
            >
              {target.kind === "wiki" ? (
                <>
                  <div className="space-y-1">
                    <label htmlFor="wiki-note-title" data-one-type-role="label" className="text-xs font-medium">
                      Title
                    </label>
                    <Input
                      id="wiki-note-title"
                      aria-label="Note title"
                      value={draftTitle}
                      disabled={saving || busy}
                      onChange={(event) => setDraftTitle(event.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="wiki-note-summary" data-one-type-role="label" className="text-xs font-medium">
                      TLDR
                    </label>
                    <Input
                      id="wiki-note-summary"
                      aria-label="Summary"
                      placeholder="One-line TLDR shown at the top of this note"
                      value={draftSummary}
                      disabled={saving || busy}
                      onChange={(event) => setDraftSummary(event.target.value)}
                    />
                  </div>
                </>
              ) : null}

              <div className="flex items-center justify-between gap-2">
                <label htmlFor="files-md-editor-body" data-one-type-role="label" className="text-xs font-medium">
                  {target.kind === "wiki" ? "Details (Markdown)" : `${headerTitle} (Markdown)`}
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {formatLineAndWordSummary(draftBody)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    onClick={() => setShowFindBar((prev) => !prev)}
                  >
                    <Search className="mr-1 size-3.5" aria-hidden="true" />
                    Find
                  </Button>
                </div>
              </div>

              {showFindBar ? (
                <div className="grid grid-cols-1 gap-2 rounded-xl border p-2.5 sm:grid-cols-[1fr_1fr_auto]">
                  <Input
                    value={findQuery}
                    onChange={(event) => setFindQuery(event.target.value)}
                    placeholder="Find text"
                    aria-label="Find text"
                  />
                  <Input
                    value={replaceQuery}
                    onChange={(event) => setReplaceQuery(event.target.value)}
                    placeholder="Replace with"
                    aria-label="Replace with"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="compact"
                    disabled={!findQuery}
                    onClick={handleReplaceAll}
                  >
                    Replace all
                  </Button>
                </div>
              ) : null}

              <Textarea
                ref={bodyTextareaRef}
                id="files-md-editor-body"
                aria-label={target.kind === "wiki" ? "Details" : `${headerTitle} content`}
                value={draftBody}
                disabled={saving || busy}
                onChange={(event) => setDraftBody(event.target.value)}
                rows={16}
                spellCheck={false}
                className="min-h-[18rem] flex-1 font-mono text-xs leading-relaxed"
              />

              {(() => {
                const distinctClaims =
                  target.kind === "wiki"
                    ? filterNonDuplicateWikiClaims(
                        activeClaims,
                        draftBody,
                        formatPlainFactText,
                      )
                    : [];
                if (target.kind !== "wiki" || distinctClaims.length === 0) return null;
                return (
                <details className="rounded-xl border px-3 py-2 text-xs">
                  <summary className="cursor-pointer font-medium">
                    Additional tracked facts ({distinctClaims.length})
                  </summary>
                  <div className="mt-2 space-y-2">
                    {distinctClaims.map((claim) => {
                      const cleanStatement = formatPlainFactText(claim.statement);
                      return (
                      <div key={claim.claimId} className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-medium">{cleanStatement}</p>
                          <p className="truncate text-muted-foreground">
                            {claim.origins.length > 0
                              ? `From ${claim.origins.join(", ")}`
                              : `Recorded ${claim.observedAt}`}
                          </p>
                        </div>
                        {onForgetWikiClaim ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="compact"
                            disabled={saving || busy}
                            aria-label={`Forget ${claim.statement}`}
                            onClick={() =>
                              setForgetTarget({
                                pageId: target.page.pageId,
                                claimId: claim.claimId,
                                statement: cleanStatement,
                              })
                            }
                          >
                            Forget
                          </Button>
                        ) : null}
                      </div>
                      );
                    })}
                  </div>
                </details>
                );
              })()}

              <div className="flex items-center justify-between gap-2 border-t pt-3">
                <Button
                  type="button"
                  variant="secondary"
                  size="action"
                  disabled={saving || busy}
                  onClick={() => {
                    if (dirty) setConfirmDiscardOpen(true);
                    else setMode("preview");
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="flow"
                  disabled={
                    saving ||
                    busy ||
                    (target.kind === "wiki" && !draftTitle.trim()) ||
                    (!dirty && target.kind === "core" && !target.isDefaultTemplate)
                  }
                >
                  {saving ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
                  {target.kind === "wiki" ? "Save changes" : `Save ${headerTitle}`}
                </Button>
              </div>
            </form>
          )}
        </div>

        <AlertDialog
          open={confirmDiscardOpen}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setConfirmDiscardOpen(false);
          }}
        >
          <AlertDialogContent data-one-type-scale="16-14-12">
            <AlertDialogHeader>
              <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
              <AlertDialogDescription>
                Your edits to {headerTitle} have not been saved to your encrypted vault yet.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep editing</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  setConfirmDiscardOpen(false);
                  onClose();
                }}
              >
                Discard
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog
          open={forgetTarget !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !saving) setForgetTarget(null);
          }}
        >
          <AlertDialogContent data-one-type-scale="16-14-12">
            <AlertDialogHeader>
              <AlertDialogTitle>Forget this fact?</AlertDialogTitle>
              <AlertDialogDescription>
                Removes &ldquo;{forgetTarget?.statement}&rdquo; from active recall and stops
                future sharing of this detail.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={saving}>Keep fact</AlertDialogCancel>
              <AlertDialogAction
                disabled={saving}
                onClick={() => {
                  if (!forgetTarget || !onForgetWikiClaim) return;
                  const targetClaim = forgetTarget;
                  setForgetTarget(null);
                  void onForgetWikiClaim(targetClaim);
                }}
              >
                Forget fact
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    );
  };

  if (nativePage) {
    return (
      <NativeFeaturePage
        open={open && target !== null}
        title={headerTitle}
        owner={owner?.userId ?? null}
        context={JSON.stringify([owner?.generation, snapshotVaultSessionEpoch(), "files-markdown-doc"])}
        layer="profile-pane"
        authoredHeader
        bodyClassName="flex flex-1 flex-col overflow-hidden"
        data-testid="files-markdown-document-sheet"
        onBack={requestClose}
      >
        {renderBody()}
      </NativeFeaturePage>
    );
  }

  return (
    <Sheet
      open={open && target !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) requestClose();
      }}
      modal={isMobile}
    >
      <SheetContent
        data-one-type-scale="16-14-12"
        side={isMobile ? "bottom" : "right"}
        showOverlay={isMobile}
        showCloseButton={false}
        contentDragDismiss={false}
        data-testid="files-markdown-document-sheet"
        className={cn(
          "gap-0 overflow-hidden p-0 motion-reduce:animate-none motion-reduce:transition-none",
          isMobile
            ? "h-[calc(100dvh-var(--app-safe-area-top-effective,0px)-2.5rem-var(--kb-height,0px))] max-h-[calc(100dvh-var(--app-safe-area-top-effective,0px)-2.5rem-var(--kb-height,0px))]"
            : "inset-y-3 right-3 h-auto w-[min(720px,calc(100vw-24px))] rounded-[var(--app-card-radius-standard)] border sm:max-w-none",
        )}
      >
        <SheetTitle className="sr-only">{headerTitle}</SheetTitle>
        <SheetDescription className="sr-only">{headerSubtitle}</SheetDescription>
        {renderBody()}
      </SheetContent>
    </Sheet>
  );
}
