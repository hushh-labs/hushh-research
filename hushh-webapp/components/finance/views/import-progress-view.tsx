"use client";

import { useEffect, useRef, useState } from "react";
import { PortfolioReviewFrame } from "./portfolio-review-layout";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { Button } from "@/components/ui/button";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";
import type { LiveHoldingPreview } from "@/lib/finance/import/live-holdings-preview";
import type { ImportExtractionProgress } from "@/lib/finance/import/extraction-progress";
import { ImportReviewPlaceholder } from "./import-review-placeholder";
import { AppStreamProgressMeter } from "@/components/app-ui/stream-progress-panel";
import { STATEMENT_FILE_ACCEPT } from "@/lib/finance/import/statement-upload";

const stageLabels = {
  idle: "Preparing your statement",
  uploading: "Uploading your statement",
  indexing: "Reading your statement",
  scanning: "Reading your statement",
  thinking: "Reading your statement",
  extracting: "Finding holdings",
  normalizing: "Checking holdings",
  validating: "Checking holdings",
  complete: "Ready to review",
  error: "Statement import stopped",
} as const;

export type ImportStage = keyof typeof stageLabels;

// Where the bar sits while a stage runs: it starts at the first number and
// eases toward the second, never reaching the next stage's start, so it only
// ever moves forward. The extraction stage is the long one, so it gets the
// widest range. This is an estimate shown for reassurance, not a measurement.
const stageRange = {
  idle: [3, 8],
  uploading: [10, 24],
  indexing: [26, 36],
  scanning: [38, 46],
  thinking: [48, 56],
  extracting: [58, 88],
  normalizing: [90, 94],
  validating: [95, 98],
  complete: [100, 100],
  error: [0, 0],
} as const satisfies Record<keyof typeof stageLabels, readonly [number, number]>;

const EASE_SECONDS = 15;
const STILL_WORKING_AFTER_SECONDS = 8;
const STALLED_STARTUP_SECONDS = 25;

function useImportProgress(stage: keyof typeof stageLabels) {
  // The shared clock wakes every consumer together, after a frame and never
  // while the page is hidden, instead of a timer of this component's own.
  const now = Math.max(Date.now(), useCoarseClock(1_000));
  const [began] = useState(() => Date.now());
  const [current, setCurrent] = useState({ stage, at: Date.now() });
  const failed = stage === "error";

  useEffect(() => {
    setCurrent({ stage, at: Date.now() });
  }, [stage]);

  const [start, ceiling] = stageRange[stage];
  const inStage = current.stage === stage ? Math.max(0, now - current.at) / 1000 : 0;
  const percent = Math.round(start + (ceiling - start) * (1 - Math.exp(-inStage / EASE_SECONDS)));
  const stalledStartup =
    !failed &&
    (stage === "idle" || stage === "uploading") &&
    inStage >= STALLED_STARTUP_SECONDS;
  return {
    percent,
    slow: !failed && (now - began) / 1000 >= STILL_WORKING_AFTER_SECONDS,
    stalledStartup,
  };
}

function fileSizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes >= 100) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.max(1, Math.round(bytes))} B`;
}

interface ImportProgressViewProps {
  stage: keyof typeof stageLabels;
  errorMessage?: string;
  /** The statement being read, shown at once so the card says what is happening to what. */
  fileName?: string;
  fileSize?: number;
  /** Holdings the server has confirmed so far; they fill the placeholder list as they arrive. */
  liveHoldings?: readonly LiveHoldingPreview[];
  holdingsTotal?: number;
  extractionProgress?: ImportExtractionProgress | null;
  onCancel?: () => void;
  onRetry?: () => void;
  onChooseFile?: (file: File) => void;
}

type ImportStatusProps = Pick<
  ImportProgressViewProps,
  "stage" | "fileName" | "fileSize" | "errorMessage" | "liveHoldings" | "holdingsTotal" | "extractionProgress"
>;

function resolveStepBadge(stage: keyof typeof stageLabels): string {
  if (stage === "idle" || stage === "uploading") return "Step 1 of 3";
  if (stage === "indexing" || stage === "scanning" || stage === "thinking" || stage === "extracting") {
    return "Step 2 of 3";
  }
  if (stage === "normalizing" || stage === "validating") return "Step 3 of 3";
  if (stage === "complete") return "Ready";
  return "";
}

function ImportStatusContent({
  stage,
  fileName,
  fileSize,
  errorMessage,
  liveHoldings,
  holdingsTotal,
  extractionProgress,
  percent,
  slow,
  stalledStartup,
}: ImportStatusProps & { percent: number; slow: boolean; stalledStartup?: boolean }) {
  const failed = stage === "error";
  const foundCount = Math.max(extractionProgress?.foundCount ?? 0, liveHoldings?.length ?? 0);
  const stepBadge = resolveStepBadge(stage);
  const countDetail =
    foundCount > 0
      ? typeof holdingsTotal === "number" && holdingsTotal >= foundCount
        ? `${foundCount} of ${holdingsTotal} holdings read`
        : `${foundCount} ${foundCount === 1 ? "holding" : "holdings"} read`
      : null;

  const primaryLine = failed
    ? errorMessage || "Try again or choose a different statement."
    : stage === "complete"
      ? "Ready to review"
      : stalledStartup
        ? "Connection is taking longer than expected. You can keep waiting or retry."
        : countDetail
          ? `${stepBadge ? `${stepBadge} · ` : ""}${stageLabels[stage]} (${countDetail})`
          : slow
            ? `${stepBadge ? `${stepBadge} · ` : ""}${stageLabels[stage]}. Still working.${
                typeof fileSize === "number" && fileSize >= 512 * 1024
                  ? " Larger statements take a little longer."
                  : " Finishing extraction."
              }`
            : `${stepBadge ? `${stepBadge} · ` : ""}${stageLabels[stage]}`;

  return <section aria-label="Statement import status" className="space-y-2">
    <div role="status" className="min-h-10 ui-text-row-description text-muted-foreground">
      <p className="font-medium text-foreground">{primaryLine}</p>
      <p className="min-h-4 truncate">
        {fileName}
        {typeof fileSize === "number" && fileSize > 0 ? ` · ${fileSizeLabel(fileSize)}` : ""}
      </p>
    </div>
    {!failed ? <AppStreamProgressMeter value={percent} label="Statement import progress" className="h-1.5 bg-muted" indicatorClassName="bg-[var(--app-accent)] motion-safe:duration-300 motion-safe:ease-out" /> : null}
  </section>;
}

function ActiveImportStatus(props: ImportStatusProps) {
  const progress = useImportProgress(props.stage);
  return <ImportStatusContent {...props} {...progress} />;
}

export function ImportProgressStatus(props: ImportStatusProps) {
  // A completed review (or stopped import) has no running clock to subscribe to.
  return props.stage === "complete" || props.stage === "error"
    ? <ImportStatusContent {...props} percent={props.stage === "complete" ? 100 : 0} slow={false} stalledStartup={false} />
    : <ActiveImportStatus {...props} />;
}

export function ImportProgressView({ stage, errorMessage, fileName, fileSize, liveHoldings, holdingsTotal, extractionProgress, onCancel, onRetry, onChooseFile }: ImportProgressViewProps) {
  const failed = stage === "error";
  const progress = useImportProgress(stage);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const showRetry = Boolean(onRetry && (failed || progress.stalledStartup));
  return <PortfolioReviewFrame
    status={stage === "complete" || stage === "error"
      ? <ImportStatusContent stage={stage} fileName={fileName} fileSize={fileSize} errorMessage={errorMessage} liveHoldings={liveHoldings} holdingsTotal={holdingsTotal} extractionProgress={extractionProgress} percent={stage === "complete" ? 100 : 0} slow={false} stalledStartup={false} />
      : <ImportStatusContent stage={stage} fileName={fileName} fileSize={fileSize} errorMessage={errorMessage} liveHoldings={liveHoldings} holdingsTotal={holdingsTotal} extractionProgress={extractionProgress} {...progress} />}
    actions={<div className="flex min-h-11 flex-wrap items-center gap-2">
      {onChooseFile ? (
        <input
          ref={fileInputRef}
          type="file"
          accept={STATEMENT_FILE_ACCEPT}
          className="sr-only"
          aria-label="Choose another PDF, CSV, or XLSX brokerage statement"
          onChange={(event) => {
            const nextFile = event.target.files?.[0];
            event.currentTarget.value = "";
            if (nextFile) onChooseFile(nextFile);
          }}
        />
      ) : null}
      {onCancel ? <ShellActionSurface variant="pill" className="min-h-11" onClick={onCancel}>{failed ? "Back" : "Cancel"}</ShellActionSurface> : null}
      {failed && onChooseFile ? (
        <ShellActionSurface variant="pill" className="min-h-11" onClick={() => fileInputRef.current?.click()}>
          Choose another file
        </ShellActionSurface>
      ) : null}
      {showRetry ? <Button size="compact" onClick={onRetry}>Try again</Button> : null}
    </div>}
  >
    {!failed && stage !== "complete" ? <ImportReviewPlaceholder rows={liveHoldings} total={holdingsTotal} extraction={extractionProgress} /> : null}
  </PortfolioReviewFrame>;
}
