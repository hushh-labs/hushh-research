"use client";

import Link from "next/link";
import { useId, useRef, useState, type ChangeEvent, type DragEvent } from "react";

import { Check, Hash, ShieldCheck } from "@/components/icons";
import { KycAgentIcon } from "@/components/icons/agents";
import { CameraIcon } from "@/components/icons/ui";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import {
  MorphyCombobox,
  type MorphyComboboxOption,
} from "@hushh/morphy/ui/searchable-combobox";
import {
  SegmentedTabs,
  type SegmentedTabOption,
} from "@hushh/morphy/ui/segmented-tabs";
import styles from "./kyc-workspace-view.module.css";

type KycWorkspaceTab = "documents" | "monitoring";

const WORKSPACE_TABS: SegmentedTabOption[] = [
  { value: "documents", label: "Documents" },
  { value: "monitoring", label: "Monitoring" },
];

const PHOTO_ID_OPTIONS: ReadonlyArray<MorphyComboboxOption> = [
  { value: "drivers_license", label: "Driver’s license" },
  { value: "state_id", label: "State ID card" },
  { value: "us_passport", label: "US passport" },
  { value: "passport_card", label: "Passport card" },
  { value: "foreign_passport", label: "Foreign passport" },
  { value: "tribal_id", label: "Tribal ID" },
  { value: "military_id", label: "Military ID" },
];

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(["application/pdf", "image/jpeg", "image/png"]);

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatVerifiedDate(verifiedAt?: string | null): string | null {
  if (!verifiedAt) return null;
  const parsed = new Date(verifiedAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function KycWorkspaceView({
  verifiedAt,
}: {
  verifiedAt?: string | null;
}) {
  const titleId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [tab, setTab] = useState<KycWorkspaceTab>("documents");
  const [photoIdType, setPhotoIdType] = useState<string>("drivers_license");
  const [dragActive, setDragActive] = useState(false);
  const [selectedFile, setSelectedFile] = useState<{ name: string; size: number } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  useBackLayer(ROUTES.ONE_IDENTITY_VERIFICATION, tab === "monitoring" ? 1 : 0, () => {
    setTab("documents");
    return true;
  });

  const selectedPhotoIdLabel =
    PHOTO_ID_OPTIONS.find((option) => option.value === photoIdType)?.label ?? "Driver’s license";
  const verifiedDate = formatVerifiedDate(verifiedAt);

  function acceptFile(file: File | undefined) {
    if (!file) return;
    if (file.type && !ALLOWED_MIME_TYPES.has(file.type)) {
      setFileError("Choose a PDF, JPG, or PNG file.");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setFileError("File exceeds the 10 MB limit.");
      return;
    }
    setFileError(null);
    setSelectedFile({ name: file.name, size: file.size });
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    acceptFile(event.target.files?.[0]);
  }

  function handleDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setDragActive(false);
    acceptFile(event.dataTransfer.files?.[0]);
  }

  function clearFile() {
    setSelectedFile(null);
    setFileError(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  return (
    <section
      aria-labelledby={titleId}
      data-testid="kyc-workspace-view"
      className={styles.workspace}
    >
      <h1 id={titleId} className="sr-only">
        KYC
      </h1>

      <SegmentedTabs
        value={tab}
        onValueChange={(next) => setTab(next as KycWorkspaceTab)}
        options={WORKSPACE_TABS}
        ariaLabel="KYC"
        variant="compact"
      />

      {tab === "documents" ? (
        <>
          <div className={styles.statusBanner} data-testid="kyc-verified-banner">
            <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
            <span>
              {verifiedDate
                ? `Identity verified on ${verifiedDate} via Stripe.`
                : "Identity verified via Stripe. Your profile shows a verified check."}
            </span>
          </div>

          <div className={styles.dropSection}>
            <label
              className={`${styles.dropzone} ${dragActive ? styles.dropzoneActive : ""}`}
              data-testid="kyc-photo-id-dropzone"
              onDragOver={(event) => {
                event.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={handleDrop}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="application/pdf,image/jpeg,image/png"
                aria-label="Choose photo ID file"
                className={styles.fileInput}
                onChange={handleFileChange}
              />

              <span className={styles.stack} aria-hidden="true">
                <span className={styles.cardLeft}>
                  <span className={styles.cardLines}>
                    <span />
                    <span />
                    <span />
                  </span>
                </span>
                <span className={styles.cardRight}>
                  <span className={styles.cardLines}>
                    <span />
                    <span />
                    <span />
                  </span>
                </span>
                <span className={styles.cardFront}>
                  <span className={styles.plusCircle}>+</span>
                </span>
              </span>

              <span className={styles.dropCopy}>
                <span className={styles.desktopDrop}>Drop a file here or</span>
                <span className={styles.chooseLabel}>Choose photo ID</span>
              </span>
            </label>

            {selectedFile ? (
              <div className={styles.selectedFileBar} data-testid="kyc-selected-file">
                <div className={styles.selectedFileInfo}>
                  <span className={styles.selectedFileName}>{selectedFile.name}</span>
                  <span className={styles.selectedFileMeta}>
                    {selectedPhotoIdLabel} · {formatBytes(selectedFile.size)} · Ready on device
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.removeButton}
                  onClick={clearFile}
                >
                  Remove
                </button>
              </div>
            ) : null}

            {fileError ? (
              <p role="alert" className={styles.noteText}>
                {fileError}
              </p>
            ) : null}

            <div className={styles.typeRow}>
              <span className={styles.typeLabel}>Photo ID type</span>
              <MorphyCombobox
                value={photoIdType}
                onValueChange={setPhotoIdType}
                options={PHOTO_ID_OPTIONS}
                aria-label="Photo ID type"
                searchPlaceholder="Search ID type..."
                variant="ghost"
                size="sm"
                align="end"
                className="min-h-[44px] font-medium text-[color:var(--app-accent)]"
                data-testid="kyc-photo-id-type"
              />
            </div>

            <div className={styles.limitsRow}>
              <span>PDF, JPG or PNG</span>
              <span>10 MB max</span>
            </div>

            <p className={styles.noteText}>
              Files stay on your device. Stripe owns live identity checks.
            </p>
          </div>

          <div className={styles.sectionHeader}>
            <h2 className={styles.sectionTitle}>Verified identity pack</h2>
          </div>

          <ul className={styles.checklist} aria-label="Identity verification items">
            <li className={styles.checklistRow}>
              <span className={styles.rowIcon}>
                <Hash className="size-4" aria-hidden="true" />
              </span>
              <div className={styles.rowBody}>
                <p className={styles.rowTitle}>Personal details</p>
                <p className={styles.rowSubtitle}>Name, birth date, address and tax ID</p>
              </div>
              <span className={styles.verifiedChip}>
                <Check className="size-3.5" aria-hidden="true" />
                Verified
              </span>
            </li>

            <li className={styles.checklistRow}>
              <span className={styles.rowIcon}>
                <KycAgentIcon className="size-5" aria-hidden="true" />
              </span>
              <div className={styles.rowBody}>
                <p className={styles.rowTitle}>Photo ID</p>
                <p className={styles.rowSubtitle}>
                  {selectedFile ? `${selectedPhotoIdLabel} · ${selectedFile.name}` : selectedPhotoIdLabel}
                </p>
              </div>
              <span className={styles.verifiedChip}>
                <Check className="size-3.5" aria-hidden="true" />
                Verified
              </span>
            </li>

            <li className={styles.checklistRow}>
              <span className={styles.rowIcon}>
                <CameraIcon className="size-5" aria-hidden="true" />
              </span>
              <div className={styles.rowBody}>
                <p className={styles.rowTitle}>Selfie</p>
                <p className={styles.rowSubtitle}>Matched to your photo ID on Stripe</p>
              </div>
              <span className={styles.verifiedChip}>
                <Check className="size-3.5" aria-hidden="true" />
                Verified
              </span>
            </li>
          </ul>
        </>
      ) : (
        <div className={styles.monitoringCard} data-testid="kyc-monitoring-panel">
          <span className={styles.monitoringIcon}>
            <ShieldCheck className="size-5" aria-hidden="true" />
          </span>
          <h2 className={styles.monitoringTitle}>No submissions yet</h2>
          <p className={styles.monitoringSubtitle}>
            You decide when One can share your verification status.
          </p>

          <div className={styles.countsGrid} aria-label="Verification status summary">
            <div className={styles.countCard}>
              <span className={styles.countValue}>
                <span className={styles.dotAmber} aria-hidden="true" />0
              </span>
              <span className={styles.countLabel}>On hold</span>
            </div>
            <div className={styles.countCard}>
              <span className={styles.countValue}>
                <span className={styles.dotBlue} aria-hidden="true" />0
              </span>
              <span className={styles.countLabel}>In progress</span>
            </div>
            <div className={styles.countCard}>
              <span className={styles.countValue}>
                <span className={styles.dotGreen} aria-hidden="true" />1
              </span>
              <span className={styles.countLabel}>Verified</span>
            </div>
          </div>
        </div>
      )}

      <div className={styles.footerRow}>
        <span className={styles.noteText}>US identity verification</span>
        <Link
          href={ROUTES.ONE_HOME}
          className={styles.footerLink}
          data-voice-control-id="identity_verification_leave"
        >
          Back to One
        </Link>
      </div>
    </section>
  );
}
