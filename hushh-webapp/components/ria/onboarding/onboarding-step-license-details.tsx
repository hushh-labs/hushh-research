"use client";

import { useEffect, useState } from "react";
import { isNative } from "@/lib/capacitor/platform";
import styles from "./onboarding-native.module.css";
import { Pencil, Shield } from "@/components/icons";
import { cn } from "@/lib/utils";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";

function EnrichingPlaceholder() {
  return <span className="h-5 w-28 animate-pulse rounded bg-muted/50" />;
}

function InfoRow({
  label,
  value,
  loading,
  numeric,
}: {
  label: string;
  value?: string | null;
  loading?: boolean;
  numeric?: boolean;
}) {
  return (
    <SettingsRow
      className={styles.detailRow}
      stackTrailingOnMobile
      title={<span>{label}</span>}
      trailing={
        <span
          className={cn(
            "block w-full min-w-0 whitespace-normal break-words text-left text-one-label font-medium leading-6 text-foreground sm:text-right",
            styles.value,
            numeric && "tabular-nums",
          )}
        >
          {loading ? <EnrichingPlaceholder /> : value?.trim() || "Not returned"}
        </span>
      }
    />
  );
}

function EditableRow({
  label,
  value,
  onChange,
  loading,
  numeric,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  loading?: boolean;
  numeric?: boolean;
}) {
  return (
    <SettingsRow
      className={styles.detailRow}
      stackTrailingOnMobile
      title={<span>{label}</span>}
      trailing={
        loading ? (
          <EnrichingPlaceholder />
        ) : (
          <div className={cn(styles.editable, "flex w-full min-w-0 items-center gap-2 sm:w-auto")}>
            <input
              aria-label={label}
              type="text"
              value={value}
              onChange={(e) => onChange(e.target.value)}
              className={cn(
                "min-w-0 flex-1 bg-transparent text-left text-one-body leading-6 text-foreground outline-none placeholder:text-muted-foreground sm:min-w-[120px] sm:max-w-[200px] sm:text-right",
                numeric && "tabular-nums",
              )}
            />
            <Pencil className="h-4 w-4 shrink-0 text-muted-foreground" />
          </div>
        )
      }
    />
  );
}

export function OnboardingStepLicenseDetails({
  advisorName,
  firmName,
  regulator,
  regulatorStatus,
  licenseExpiry,
  certifications,
  city,
  pinZip,
  crdNumber,
  onAdvisorNameChange,
  onCityChange,
  onPinZipChange,
  isEnriching,
}: {
  advisorName: string;
  firmName: string;
  regulator: string;
  regulatorStatus: string;
  licenseExpiry: string;
  certifications: string[];
  city: string;
  pinZip: string;
  crdNumber: string;
  onAdvisorNameChange: (value: string) => void;
  onCityChange: (value: string) => void;
  onPinZipChange: (value: string) => void;
  isEnriching: boolean;
}) {
  const [native, setNative] = useState(false);
  useEffect(() => setNative(isNative()), []);
  const certificationLabel =
    certifications.length > 0 ? certifications.join(", ") : "Not returned";
  const regulatorLine =
    regulator || regulatorStatus
      ? `${regulator || "Regulator"} - ${regulatorStatus || "Status pending"}`
      : "Regulator status pending";

  return (
    <div className={cn(styles.details, "space-y-4")} data-native={native || undefined} data-testid="ria-license-details-grid">
      {/* Regulator shield card (full-width, replaces the old status pill). */}
      <div
        className="flex items-start gap-3 rounded-[var(--app-card-radius-compact)] border border-border bg-background/80 p-4 shadow-sm backdrop-blur-md"
        data-testid="ria-license-regulator-card"
      >
        <Shield
          className="mt-0.5 h-[19px] w-[19px] shrink-0 text-foreground"
          strokeWidth={1.7}
        />
        <span className="min-w-0 text-[14px] font-medium leading-6 text-foreground">
          {regulatorLine}
        </span>
      </div>

      <SettingsGroup embedded separatorInset>
        <EditableRow
          label="Advisor"
          value={advisorName}
          onChange={onAdvisorNameChange}
        />

        <InfoRow label="Firm" value={firmName} loading={isEnriching && !firmName} />

        <InfoRow label="CRD" value={crdNumber} numeric />
      </SettingsGroup>

      <SettingsGroup embedded separatorInset>
        <InfoRow label="Expiry" value={licenseExpiry} />

        <InfoRow
          label="Certifications"
          value={certificationLabel}
          loading={isEnriching && certifications.length === 0}
        />
      </SettingsGroup>

      <SettingsGroup embedded separatorInset>
        <EditableRow
          label="City"
          value={city}
          onChange={onCityChange}
          loading={isEnriching && !city}
        />

        <EditableRow
          label="Pin / Zip"
          value={pinZip}
          onChange={onPinZipChange}
          numeric
        />
      </SettingsGroup>
    </div>
  );
}
