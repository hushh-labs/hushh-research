"use client";

import { AlertCircle, CheckCircle2, Loader2, Plus } from "@/components/icons";
import { Button } from "@hushh/morphy/ui/button";
import { cn } from "@/lib/utils";

const SUPPORTED_REGULATORS = ["SEBI", "SEC", "DFSA", "FCA", "MAS"];

export function OnboardingStepLicense({
  licenseNumber,
  onLicenseNumberChange,
  verificationStatus,
  onVerify,
  onBypassVerification,
  verificationBypassEnabled = false,
}: {
  licenseNumber: string;
  onLicenseNumberChange: (value: string) => void;
  verificationStatus: "idle" | "verifying" | "found" | "not_found" | "error";
  onVerify: () => void;
  onBypassVerification?: () => void;
  verificationBypassEnabled?: boolean;
}) {
  const canVerify =
    licenseNumber.trim().length > 0 && verificationStatus !== "verifying";

  return (
    <div className="space-y-5">
      <div className="overflow-hidden rounded-[14px] border-[1.5px] border-border bg-background/80 shadow-md backdrop-blur-md">
        <label
          htmlFor="ria-license-number"
          className="flex min-h-11 items-center gap-3 px-4"
        >
          <span data-one-type-role="label" className="shrink-0 text-one-label text-muted-foreground">
            Licence
          </span>
          <input
            id="ria-license-number"
            type="text"
            value={licenseNumber}
            onChange={(event) => onLicenseNumberChange(event.target.value)}
            placeholder="INA00123456 or 7413463"
            className={cn(
              "min-w-0 flex-1 h-11 bg-transparent text-right text-one-label font-medium tabular-nums text-foreground placeholder:text-muted-foreground/50 outline-none",
              verificationStatus === "not_found" &&
                "text-[color:var(--ria-warning-text)]",
              verificationStatus === "error" && "text-[color:var(--ria-danger-text)]"
            )}
          />
        </label>
      </div>

      <Button
        type="button"
        disabled={!canVerify}
        loading={verificationStatus === "verifying"}
        onClick={onVerify}
        data-one-type-role="action"
        className="h-[50px] min-h-[50px] w-full text-one-action font-semibold"
        variant="blue-gradient"
        size="lg"
      >
        Verify licence
      </Button>

      {verificationBypassEnabled && onBypassVerification ? (
        <Button
          type="button"
          disabled={!licenseNumber.trim() || verificationStatus === "verifying"}
          onClick={onBypassVerification}
          data-one-type-role="action"
          className="h-11 min-h-11 w-full text-one-caption"
          variant="none"
          effect="fade"
          size="lg"
        >
          Bypass for dev / UAT
        </Button>
      ) : null}

      {verificationStatus !== "idle" ? (
        <div className="space-y-3">
          {verificationStatus === "verifying" ? (
            <div className="flex items-center gap-3 rounded-[18px] border border-[color:var(--ria-divider-outer)] bg-white px-4 py-3">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[color:var(--ria-gold)]" />
              <p className="text-one-body text-[color:var(--ria-muted)]">
                Checking regulatory databases...
              </p>
            </div>
          ) : null}

          {verificationStatus === "found" ? (
            <div
              className="flex min-h-[58px] items-center justify-between gap-3 rounded-[18px] border px-4 py-3.5"
              style={{
                borderColor: "var(--app-card-border-standard)",
                backgroundColor: "var(--app-card-surface-default-solid)",
              }}
            >
              <span className="flex items-center gap-3">
                <CheckCircle2
                  className="h-5 w-5 shrink-0"
                  style={{ color: "var(--app-secondary-label)" }}
                />
                <span
                  className="text-one-heading font-semibold"
                  style={{ color: "var(--app-label)" }}
                >
                  Registration verified
                </span>
              </span>
              <Plus
                className="h-4 w-4 shrink-0"
                style={{ color: "var(--ria-gold)" }}
              />
            </div>
          ) : null}

          {verificationStatus === "not_found" ? (
            <div className="rounded-[18px] border border-[color:var(--ria-warning-border)] bg-[color:var(--ria-warning-bg)] px-4 py-3">
              <div className="flex items-center gap-3">
                <AlertCircle className="h-4 w-4 shrink-0 text-[color:var(--ria-warning-text)]" />
                <p className="text-one-label font-medium text-[color:var(--ria-warning-text)]">
                  No matching registration found.
                </p>
              </div>
              <p className="mt-1 pl-7 text-one-caption text-muted-foreground">
                Try a different licence number.
              </p>
            </div>
          ) : null}

          {verificationStatus === "error" ? (
            <div className="flex items-center gap-3 rounded-[18px] border border-[color:var(--ria-danger-border)] bg-[color:var(--ria-danger-bg)] px-4 py-3">
              <AlertCircle className="h-4 w-4 shrink-0 text-[color:var(--ria-danger-text)]" />
              <p className="text-one-label font-medium text-[color:var(--ria-danger-text)]">
                Something went wrong. Please try again.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="space-y-3">
        <p className="ui-text-section-label px-[6px]">Supported Regulators</p>
        <div className="flex flex-wrap gap-2">
          {SUPPORTED_REGULATORS.map((regulator) => (
            <span
              key={regulator}
              className="inline-flex h-[34px] items-center rounded-xl border border-border bg-muted/20 px-3.5 text-one-action font-medium text-foreground"
            >
              {regulator}
            </span>
          ))}
        </div>
        <p className="text-one-caption text-muted-foreground">
          {verificationBypassEnabled
            ? "Development and UAT can bypass live verification for testing only."
            : "One verifies your identity against FINRA and SEC records before unlocking the advisory workflow."}
        </p>
      </div>
    </div>
  );
}
