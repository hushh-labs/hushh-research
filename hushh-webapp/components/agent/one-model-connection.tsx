import { MicrosoftAzureLogo } from "@/components/brand/microsoft-azure-logo";
import { OpenAiLogo } from "@/components/brand/openai-logo";
import { Cloud, Cpu } from "@/components/icons";
import type { ModelPreference } from "@/lib/services/model-preference-service";
import { cn } from "@/lib/utils";

const INTERNAL_DEPLOYMENT_SLUGS = new Set([
  "one-chat",
  "default",
  "model",
  "chat",
]);

export function formatOwnerModelDisplayLabel(
  providerKey?: string,
  rawModel?: string,
): string {
  const labels: Record<string, string> = {
    azure_openai: "Azure AI",
    gemini: "Gemini",
    openai: "OpenAI",
  };
  const provider = labels[providerKey ?? ""] ?? "Private AI";
  const trimmed = String(rawModel ?? "").trim();
  if (!trimmed) return provider;
  const lower = trimmed.toLowerCase();
  if (
    INTERNAL_DEPLOYMENT_SLUGS.has(lower) ||
    lower === provider.toLowerCase()
  ) {
    return provider;
  }
  const heliumMatch = /^gemini[-_ ]+(?:(\d+(?:\.\d+)?)[-_ ]+)?helium$/i.exec(trimmed);
  if (heliumMatch && providerKey === "gemini") {
    const version = heliumMatch[1];
    return version ? `${provider} ${version} Helium` : `${provider} Helium`;
  }
  const geminiMatch = /^gemini[-_ ]+(\d+(?:\.\d+)?)(?:[-_ ]+(hydrogen|helium|pro|flash(?:[-_ ]+lite)?|ultra|nano))?/i.exec(
    trimmed,
  );
  if (geminiMatch && providerKey === "gemini") {
    const version = geminiMatch[1];
    const tier = geminiMatch[2]
      ? geminiMatch[2]
          .split(/[-_ ]+/)
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
          .join(" ")
      : "";
    if (!tier) return `${provider} ${version}`;
    if (tier === "Hydrogen" || tier === "Helium") return `${provider} ${version} ${tier}`;
    return `${provider} · ${version} ${tier}`;
  }
  const gptMatch = /^(gpt[-_ ]*[0-9][a-z0-9.-]*)/i.exec(trimmed);
  if (gptMatch) {
    const normalizedGpt = gptMatch[1]!
      .replace(/^gpt[-_ ]*/i, "GPT-")
      .replace(/-(mini|nano)$/i, (_, s: string) => ` ${s.charAt(0).toUpperCase()}${s.slice(1).toLowerCase()}`);
    return `${provider} · ${normalizedGpt}`;
  }
  return `${provider} · ${trimmed}`;
}

/** Decorative mark for the model provider. The label carries the provider name. */
export function OneModelProviderIcon({
  providerKey,
  modelId,
  className,
}: {
  providerKey?: string;
  modelId?: string;
  className?: string;
}) {
  const provider = String(providerKey ?? "").trim().toLowerCase();
  const model = String(modelId ?? "").trim().toLowerCase();
  const markClass = cn(
    "size-3.5 shrink-0 text-foreground/80 dark:text-foreground/85",
    className,
  );

  if (provider === "gemini" || /^gemini(?:[-_ ]|$)/.test(model)) {
    return <Cloud aria-hidden="true" className={markClass} />;
  }
  if (provider === "azure_openai" || provider === "azure") {
    return <MicrosoftAzureLogo tone="brand" decorative className={markClass} />;
  }
  if (provider === "openai" || /^(?:gpt|o1|o3|o4)(?:[-_ ]|$)/.test(model)) {
    return <OpenAiLogo decorative className={markClass} />;
  }
  return (
    <Cpu
      aria-hidden="true"
      className={cn(
        "size-3.5 shrink-0 text-foreground/65 dark:text-foreground/75",
        className,
      )}
    />
  );
}

/** Short responsive denotation for narrow header viewports without awkward ellipsis clipping. */
export function formatOwnerModelCompactLabel(
  providerKey?: string,
  rawModel?: string,
): string {
  const full = formatOwnerModelDisplayLabel(providerKey, rawModel);
  const heliumMatch = /^Gemini(?:\s+(\d+(?:\.\d+)?))?\s+Helium$/i.exec(full);
  if (heliumMatch) {
    return heliumMatch[1] ? `Gemini ${heliumMatch[1]} · He` : "Gemini · He";
  }
  const hydrogenMatch = /^Gemini\s+(\d+(?:\.\d+)?)\s+Hydrogen$/i.exec(full);
  if (hydrogenMatch) {
    return `Gemini ${hydrogenMatch[1]} · H`;
  }
  const geminiTierMatch = /^Gemini\s*·\s*(\d+(?:\.\d+)?)\s+(Pro|Flash(?:\s+Lite)?|Ultra|Nano)$/i.exec(full);
  if (geminiTierMatch) {
    return `Gemini ${geminiTierMatch[2]}`;
  }
  return full;
}

/**
 * Compact header subtitle cue when the owner switched off the default cloud
 * model. Returns null on the default model (or when no default is declared) so
 * idle One keeps a calm "Ready" line with zero extra chrome.
 */
export function formatNonDefaultHeaderModelLabel(
  preference: ModelPreference | null | undefined,
): string | null {
  const effective = preference?.effective_model?.trim();
  if (!preference || !effective) return null;
  const choices = preference.choices ?? [];
  if (!choices.some((choice) => choice.is_default)) return null;
  const current = choices.find((choice) => choice.model_id === effective);
  if (current?.is_default) return null;
  const rawLabel =
    current?.label ||
    formatOwnerModelDisplayLabel(preference.effective_provider, effective);
  const compact = rawLabel
    .replace(/^Gemini(?:\s+·|\s+4)?\s+/i, "")
    .replace(/^(?:OpenAI|Azure AI|Private AI)\s*·\s*/i, "")
    .trim();
  return compact || rawLabel.trim() || null;
}

/** A configured connection is a calm consumer label; only an admitted catalog is a picker. */
export function OneModelConnection({
  connection,
  fullWidth = false,
}: {
  connection: ModelPreference;
  fullWidth?: boolean;
}) {
  const displayLabel = formatOwnerModelDisplayLabel(
    connection.effective_provider,
    connection.effective_model,
  );
  const compactLabel = formatOwnerModelCompactLabel(
    connection.effective_provider,
    connection.effective_model,
  );
  const hasResponsiveCompact = !fullWidth && compactLabel !== displayLabel;
  return (
    <span
      data-testid="agent-chat-model-connection"
      role="group"
      aria-label={`One's AI: ${displayLabel}`}
      title={displayLabel}
      className={`flex items-center gap-1.5 rounded-full border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] px-3 text-[12px] font-medium tracking-[-0.01em] text-foreground/90 shadow-[var(--app-glass-shadow)] [backdrop-filter:blur(var(--app-surface-blur-budget,10px))] [-webkit-backdrop-filter:blur(var(--app-surface-blur-budget,10px))] [contain:layout_style_paint] transition-[background-color,border-color,color] duration-[140ms] dark:border-white/[0.12] dark:bg-[rgba(14,14,18,0.78)] dark:text-foreground/90 ${fullWidth ? "min-h-11 w-full px-3 py-2" : "agent-chat-model-connection h-11 max-w-[9.5rem] shrink-0 xl:max-w-[14rem]"}`}
    >
      <OneModelProviderIcon
        providerKey={connection.effective_provider}
        modelId={connection.effective_model}
      />
      {hasResponsiveCompact ? (
        <>
          <span
            data-testid="agent-chat-model-label-compact"
            aria-hidden="true"
            className="min-w-0 break-words leading-4 xl:hidden"
          >
            {compactLabel}
          </span>
          <span
            data-testid="agent-chat-model-label-full"
            className="hidden min-w-0 break-words leading-4 xl:inline"
          >
            {displayLabel}
          </span>
        </>
      ) : (
        <span className={`min-w-0 leading-4 ${fullWidth ? "break-all" : "break-words"}`}>
          {displayLabel}
        </span>
      )}
    </span>
  );
}
