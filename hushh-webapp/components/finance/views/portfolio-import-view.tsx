// components/kai/views/portfolio-import-view.tsx

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Database, FileUp, Loader2 } from "@/components/icons";

import { AppPageContentRegion } from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { scrollAppToTop } from "@/lib/navigation/use-scroll-reset";
import { cn } from "@/lib/utils";
import finance from "@/components/finance/shared/finance-workspace.module.css";
import { FinanceSourcePicker } from "@/components/finance/onboarding/finance-onboarding";
import { STATEMENT_FILE_ACCEPT, statementFileError } from "@/lib/finance/import/statement-upload";

const PlaidIcon = ({ className, ...props }: React.SVGProps<SVGSVGElement>) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    {...props}
    className={cn(className, "!h-4 !w-4")}
  >
    <path d="M4 10.4V20a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1v-9.6" />
    <path d="M14 10.4V20a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1v-9.6" />
    <path d="M9 3H5a1 1 0 0 0-1 1v2.6h6V4a1 1 0 0 0-1-1z" />
    <path d="M19 3h-4a1 1 0 0 0-1 1v2.6h6V4a1 1 0 0 0-1-1z" />
  </svg>
);

interface PortfolioImportViewProps {
  onFileSelect: (file: File) => void;
  onSkip?: () => void;
  onPreloadSchema?: () => void;
  onConnectPlaid?: (environment?: string | null) => void;
  onCancelPlaid?: () => void;
  plaidStage?: "idle" | "preparing" | "open" | "saving";
  plaidNotice?: string | null;
  plaidConnectionError?: string | null;
  isUploading?: boolean;
  isSkippingSource?: boolean;
  isPreloadingSchema?: boolean;
  isConnectingPlaid?: boolean;
  plaidConfigured?: boolean;
  /** Local development can target Plaid sandbox without exposing environment controls in One. */
  plaidLocalDualEnvironmentEnabled?: boolean;
  /** Setup routes provide their own single terminal deferral action. */
  showSkip?: boolean;
  presentation?: "list" | "onboarding" | "dashboard";
  onSetupBack?: () => void;
}

/**
 * Setup and empty Portfolio use the same source cards and import handlers.
 */
export function PortfolioImportView({
  onFileSelect,
  onSkip,
  onPreloadSchema,
  onConnectPlaid,
  onCancelPlaid,
  plaidStage = "idle",
  plaidNotice = null,
  plaidConnectionError,
  isUploading = false,
  isSkippingSource = false,
  isPreloadingSchema = false,
  isConnectingPlaid = false,
  plaidConfigured = true,
  plaidLocalDualEnvironmentEnabled = false,
  showSkip = true,
  presentation = "list",
  onSetupBack,
}: PortfolioImportViewProps) {
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    scrollAppToTop("auto");
  }, []);

  const selectStatement = useCallback(
    (file: File) => {
      const validationError = statementFileError(file);
      if (validationError) {
        setSelectionError(validationError);
        return;
      }
      setSelectionError(null);
      onFileSelect(file);
    },
    [onFileSelect],
  );

  const handleFileChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (file) {
        selectStatement(file);
      }
      event.currentTarget.value = "";
    },
    [selectStatement],
  );

  const handleConnectPlaid = useCallback(() => {
    if (
      !onConnectPlaid ||
      isUploading ||
      isPreloadingSchema ||
      isConnectingPlaid ||
      !plaidConfigured
    ) {
      return;
    }
    onConnectPlaid(plaidLocalDualEnvironmentEnabled ? "sandbox" : undefined);
  }, [
    isConnectingPlaid,
    isPreloadingSchema,
    isUploading,
    onConnectPlaid,
    plaidConfigured,
    plaidLocalDualEnvironmentEnabled,
  ]);

  const handlePreloadSchema = useCallback(() => {
    if (!onPreloadSchema || isUploading || isPreloadingSchema) {
      return;
    }
    onPreloadSchema();
  }, [isPreloadingSchema, isUploading, onPreloadSchema]);

  const isPlaidOverlayOpen = plaidStage === "open";
  const isPlaidBusy = isConnectingPlaid && !isPlaidOverlayOpen;
  const isBusy = isUploading || isPreloadingSchema || isPlaidBusy || isSkippingSource;
  const plaidStatusLabel =
    plaidStage === "saving"
      ? "Saving brokerage connection…"
      : plaidStage === "preparing" || isPlaidBusy
        ? "Preparing Plaid connection…"
        : undefined;

  if (presentation !== "list") {
    const isSetup = presentation === "onboarding";
    return <>
      <input ref={fileInputRef} type="file" accept={STATEMENT_FILE_ACCEPT} onChange={handleFileChange}
        className="sr-only" disabled={isBusy} aria-label="Choose a PDF, CSV, or XLSX brokerage statement" />
      <FinanceSourcePicker onConnect={handleConnectPlaid} onStatement={() => fileInputRef.current?.click()}
        onSample={handlePreloadSchema} onSkip={isSetup ? onSkip : undefined}
        onBack={isSetup ? onSetupBack : undefined} embedded={!isSetup} busy={isBusy}
        plaidAvailable={Boolean(onConnectPlaid && plaidConfigured)} sampleAvailable={Boolean(onPreloadSchema)}
        status={isSkippingSource ? "Continuing…" : plaidStatusLabel ? plaidStatusLabel : isPreloadingSchema ? "Loading sample…" : isUploading ? "Importing statement…" : undefined}
        notice={plaidNotice}
        onCancelPlaid={plaidStage === "preparing" ? onCancelPlaid : undefined}
        error={selectionError ?? plaidConnectionError} />
    </>;
  }

  return (
    <div className={`app-type-compact ${finance.workspace} w-full pb-2`}>
      <AppPageContentRegion className="mx-auto max-w-lg space-y-4">
        <PageHeader title="Import portfolio" accent="neutral" className={finance.compactPageHeader} />
        <input
          ref={fileInputRef}
          type="file"
          accept={STATEMENT_FILE_ACCEPT}
          onChange={handleFileChange}
          className="sr-only"
          disabled={isBusy}
          aria-label="Choose a PDF, CSV, or XLSX brokerage statement"
        />

        <SettingsGroup
          embedded
          separatorInset
          rowSizing="uniform"
          testId="portfolio-import-source-options"
        >
        <SettingsRow
          icon={PlaidIcon as any}
          iconTone="blue"
          title={
            plaidConfigured
              ? plaidStage === "saving"
                ? "Saving brokerage connection"
                : isPlaidBusy
                  ? "Preparing Plaid connection"
                  : "Connect a bank or brokerage"
              : "Bank connection unavailable"
          }
          description={
            plaidConfigured
              ? plaidStage === "preparing"
                ? "Starting secure Plaid Link…"
                : "Read-only sync via Plaid · Credentials never shared"
              : "Use a statement instead"
          }
          onClick={handleConnectPlaid}
          disabled={!onConnectPlaid || !plaidConfigured || isBusy}
          chevron={!isPlaidBusy && plaidConfigured}
          trailing={
            plaidStage === "preparing" && onCancelPlaid ? (
              <MorphyButton
                type="button"
                variant="none"
                effect="fade"
                size="sm"
                onClick={(event) => {
                  event.stopPropagation();
                  onCancelPlaid();
                }}
              >
                Cancel
              </MorphyButton>
            ) : isPlaidBusy ? (
              <Loader2
                className="h-4 w-4 animate-spin text-muted-foreground"
                aria-label="Opening brokerage connection"
              />
            ) : undefined
          }
          testId="portfolio-import-connect-brokerage"
        />
        <SettingsRow
          icon={FileUp}
          iconTone="accent"
          title={isUploading ? "Importing statement" : "Upload a statement"}
          description="PDF, CSV, or XLSX (up to 25 MB) · Broker export, encrypted in your vault"
          onClick={() => fileInputRef.current?.click()}
          disabled={isBusy}
          chevron={!isUploading}
          trailing={
            isUploading ? (
              <Loader2
                className="h-4 w-4 animate-spin text-muted-foreground"
                aria-label="Importing statement"
              />
            ) : undefined
          }
          testId="portfolio-import-upload-statement"
        />
        {onPreloadSchema ? (
          <SettingsRow
            icon={Database}
            iconTone="purple"
            title={
              isPreloadingSchema
                ? "Loading sample brokerage"
                : "Try a sample portfolio"
            }
            description="Explore with demo holdings"
            onClick={handlePreloadSchema}
            disabled={isBusy}
            chevron={!isPreloadingSchema}
            trailing={
              isPreloadingSchema ? (
                <Loader2
                  className="h-4 w-4 animate-spin text-muted-foreground"
                  aria-label="Loading sample brokerage"
                />
              ) : undefined
            }
            testId="portfolio-import-load-sample"
          />
        ) : null}
        </SettingsGroup>

        {selectionError || plaidConnectionError ? (
          <p className="ui-text-row-description px-1 text-destructive" role="alert">
            {selectionError ?? plaidConnectionError}
          </p>
        ) : plaidNotice && !isBusy ? (
          <p className="ui-text-row-description px-1 text-muted-foreground" role="status">
            {plaidNotice}
          </p>
        ) : null}

        {showSkip && onSkip ? (
          <div className="pt-0.5 text-center">
            <MorphyButton
              variant="none"
              effect="fade"
              onClick={onSkip}
              disabled={isBusy}
              className="ui-text-row-description min-h-11 rounded-full px-4 text-muted-foreground hover:text-foreground"
            >
              I&apos;ll link this later
            </MorphyButton>
          </div>
        ) : null}
      </AppPageContentRegion>
    </div>
  );
}
