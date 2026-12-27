"use client";

import { Briefcase, ChevronRight as CaretRight } from "@/components/icons";
import { useSettingsRowIconMotion } from "@/components/app-ui/settings-ui";
import {
  ProfilePreferenceAccentIcon,
  ProfilePreferenceAiConnectionIcon,
  ProfilePreferenceAppearanceIcon,
  ProfilePreferenceGuideBookIcon,
  ProfilePreferenceReasoningIcon,
  ProfilePreferenceVoiceIcon,
} from "./profile-pane-icons";
import { ThemeToggleLean } from "@/components/theme-toggle";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useSettings } from "@/lib/services/settings-service";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import type { AppAccent } from "@/lib/theme/accent";
import styles from "./profile-appearance-preferences.module.css";

const ACCENT_LABELS: Readonly<Record<AppAccent, string>> = {
  blue: "Blue",
  gold: "Molten Gold",
};

type AppearancePreferencesProps = {
  accent: AppAccent;
  onAccentChange: (accent: AppAccent) => void;
  onFinanceClick?: () => void;
  onGeminiClick: () => void;
  onVoiceClick: () => void;
  onCoreFilesClick: () => void;
};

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
  onFinanceClick,
  onGeminiClick,
  onVoiceClick,
  onCoreFilesClick,
}: AppearancePreferencesProps) {
  const [settings, updateSettings] = useSettings();
  const appearanceMotion = useSettingsRowIconMotion<HTMLDivElement>(true);
  const accentMotion = useSettingsRowIconMotion<HTMLDivElement>(true);
  const reasoningMotion = useSettingsRowIconMotion<HTMLDivElement>(true);
  const financeMotion = useSettingsRowIconMotion<HTMLButtonElement>(true);
  const aiMotion = useSettingsRowIconMotion<HTMLButtonElement>(true);
  const voiceMotion = useSettingsRowIconMotion<HTMLButtonElement>(true);
  const coreFilesMotion = useSettingsRowIconMotion<HTMLButtonElement>(true);
  const toggleAgentTrace = async (showAgentTrace: boolean) => {
    try {
      await updateSettings({ showAgentTrace });
    } catch {
      morphyToast.error("Couldn’t save preference.");
    }
  };
  return (
    <section
      className={styles.root}
      aria-label="Preferences"
      data-profile-appearance-preferences
    >
      <div className={styles.card}>
        <div
          className={`${styles.row} ${styles.themeRow}`}
          {...appearanceMotion}
        >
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

        <div
          className={styles.row}
          {...accentMotion}
        >
          <span className={styles.icon}>
            <ProfilePreferenceAccentIcon />
          </span>
          <RowCopy title="Accent" description="Highlights, tabs, and actions." />
          <span className={styles.trailing}>
            <Select
              preferMorphyPopover
              value={accent}
              onValueChange={(next) => onAccentChange(next as AppAccent)}
            >
              <SelectTrigger
                className={styles.selectWrap}
                data-accent-picker="true"
                aria-label="App accent color"
              >
                <span className="inline-flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={styles.accentDot}
                    data-accent-choice={accent}
                  />
                  <SelectValue>{ACCENT_LABELS[accent] ?? "Blue"}</SelectValue>
                </span>
              </SelectTrigger>
              <SelectContent align="end" position="popper">
                <SelectItem value="blue">
                  <span className="inline-flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={styles.accentDot}
                      style={{ background: "var(--accent-preview-blue)" }}
                    />
                    <span>Blue</span>
                  </span>
                </SelectItem>
                <SelectItem value="gold">
                  <span className="inline-flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={styles.accentDot}
                      style={{ background: "var(--accent-preview-gold)" }}
                    />
                    <span>Molten Gold</span>
                  </span>
                </SelectItem>
              </SelectContent>
            </Select>
          </span>
        </div>

        <div
          className={styles.row}
          {...reasoningMotion}
        >
          <span className={styles.icon}>
            <ProfilePreferenceReasoningIcon />
          </span>
          <RowCopy
            title="Reasoning & tools"
            description="Show thought process and tool activity in Chat."
          />
          <span className={styles.trailing}>
            <Switch
              size="ios"
              aria-label="Reasoning and tools"
              checked={settings?.showAgentTrace === true}
              disabled={!settings}
              onCheckedChange={(checked) => void toggleAgentTrace(checked)}
            />
          </span>
        </div>

        {onFinanceClick ? (
          <button
            type="button"
            className={`${styles.row} ${styles.action}`}
            onClick={onFinanceClick}
            data-testid="profile-preferences-finance-row"
            {...financeMotion}
          >
            <span className={styles.icon}>
              <Briefcase className="size-4 text-[color:var(--app-accent)]" aria-hidden="true" />
            </span>
            <RowCopy
              title="Finance & Investing"
              description="Risk profile, horizon, and loss comfort."
            />
            <span className={`${styles.trailing} ${styles.chevron}`}>
              <CaretRight aria-hidden="true" />
            </span>
          </button>
        ) : null}

        <button
          type="button"
          className={`${styles.row} ${styles.action}`}
          onClick={onGeminiClick}
          {...aiMotion}
        >
          <span className={styles.icon}>
            <ProfilePreferenceAiConnectionIcon />
          </span>
          <RowCopy title="AI connection" description="Cloud or your own key." />
          <span className={`${styles.trailing} ${styles.chevron}`}>
            <CaretRight aria-hidden="true" />
          </span>
        </button>

        <button
          type="button"
          className={`${styles.row} ${styles.action}`}
          onClick={onVoiceClick}
          {...voiceMotion}
        >
          <span className={styles.icon}>
            <ProfilePreferenceVoiceIcon />
          </span>
          <RowCopy title="Voice" description="Abilities and safety controls." />
          <span className={`${styles.trailing} ${styles.chevron}`}>
            <CaretRight aria-hidden="true" />
          </span>
        </button>

        <button
          type="button"
          className={`${styles.row} ${styles.action}`}
          onClick={onCoreFilesClick}
          {...coreFilesMotion}
        >
          <span className={styles.icon}>
            <ProfilePreferenceGuideBookIcon />
          </span>
          <RowCopy title="Style and core files" description="Purpose, writing and memory." />
          <span className={`${styles.trailing} ${styles.chevron}`}>
            <CaretRight aria-hidden="true" />
          </span>
        </button>
      </div>
    </section>
  );
}
