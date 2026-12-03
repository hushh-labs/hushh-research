"use client";

import type { ReactNode } from "react";
import { Brain, ChevronDown } from "@/components/icons";
import {
  ProfilePreferenceAccentIcon,
  ProfilePreferenceAppearanceIcon,
  ProfilePreferenceVoiceIcon,
} from "./profile-pane-icons";
import { ThemeToggleLean } from "@/components/theme-toggle";
import type { AppAccent } from "@/lib/theme/accent";
import styles from "./profile-appearance-preferences.module.css";

const ACCENT_LABELS: Readonly<Record<AppAccent, string>> = {
  blue: "Blue",
  gold: "Molten Gold",
};

type AppearancePreferencesProps = {
  accent: AppAccent;
  onAccentChange: (accent: AppAccent) => void;
  onGeminiClick: () => void;
  onVoiceClick: () => void;
};

function RowIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

function ChevronIcon() {
  return (
    <RowIcon>
      <path d="m9 6 6 6-6 6" />
    </RowIcon>
  );
}

function RowCopy({ title, description }: { title: string; description?: string }) {
  return (
    <span className={styles.copy}>
      <span className={styles.title}>{title}</span>
      {description ? <span className={styles.description}>{description}</span> : null}
    </span>
  );
}

/** The Profile pane owns the header and flush 20px rail; this card pairs a
 * balanced full-width Light | System | Dark selector (System always centered)
 * with a swatch-backed accent picker and crisp capability rows. */
export function ProfileAppearancePreferences({
  accent,
  onAccentChange,
  onGeminiClick,
  onVoiceClick,
}: AppearancePreferencesProps) {
  return (
    <section
      className={styles.root}
      aria-label="Appearance and preferences"
      data-profile-appearance-preferences
    >
      <div className={styles.card}>
        <div className={`${styles.row} ${styles.themeRow}`}>
          <div className={styles.themeHeading}>
            <span className={styles.icon}>
              <ProfilePreferenceAppearanceIcon />
            </span>
            <RowCopy title="Appearance" description="Match your device or lock a mode." />
          </div>
          <span className={styles.themeTrailing}>
            <ThemeToggleLean
              size="expanded"
              showLabels
              className={styles.themeControl}
            />
          </span>
        </div>

        <div className={styles.row}>
          <span className={styles.icon}>
            <ProfilePreferenceAccentIcon />
          </span>
          <RowCopy title="Accent" description="Highlights, tabs, and actions." />
          <span className={styles.trailing}>
            <span className={styles.selectWrap} data-accent-picker="true">
              <span
                aria-hidden="true"
                className={styles.accentDot}
                data-accent-choice={accent}
              />
              <span aria-hidden="true" className={styles.selectLabel}>
                {ACCENT_LABELS[accent] ?? "Blue"}
              </span>
              <ChevronDown aria-hidden="true" className={styles.selectChevron} />
              <select
                className={styles.select}
                value={accent}
                onChange={(event) => onAccentChange(event.target.value as AppAccent)}
                aria-label="App accent color"
              >
                <option value="blue">Blue</option>
                <option value="gold">Molten Gold</option>
              </select>
            </span>
          </span>
        </div>

        <button
          type="button"
          className={`${styles.row} ${styles.action}`}
          onClick={onGeminiClick}
        >
          <span className={styles.icon}>
            <Brain />
          </span>
          <RowCopy title="AI connection" description="Cloud or your own key." />
          <span className={`${styles.trailing} ${styles.chevron}`}>
            <ChevronIcon />
          </span>
        </button>

        <button
          type="button"
          className={`${styles.row} ${styles.action}`}
          onClick={onVoiceClick}
        >
          <span className={styles.icon}>
            <ProfilePreferenceVoiceIcon />
          </span>
          <RowCopy title="Voice" description="Abilities and safety controls." />
          <span className={`${styles.trailing} ${styles.chevron}`}>
            <ChevronIcon />
          </span>
        </button>
      </div>
    </section>
  );
}
