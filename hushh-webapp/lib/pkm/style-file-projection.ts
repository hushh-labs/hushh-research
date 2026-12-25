"use client";

/**
 * Settings to `style.md`: the other half of the two-way sync. A saved writing
 * style is written into the owner's style file as the same "- Label: value"
 * lines the file already uses, so the file never disagrees with Settings.
 *
 * Settings owns tone, length, language and em dashes. The standing note is only
 * replaced while it is still the one Settings saved last; a note the owner wrote
 * in the file by hand stays, as does every other line.
 *
 * This never writes Settings back (`syncStyleFromMemoryV2` does that, and only
 * for lines the owner or One changed in the file), so the two cannot loop.
 */
import {
  OWNER_STYLE_LANGUAGE_LABEL,
  OWNER_STYLE_LENGTH_LABEL,
  OWNER_STYLE_TONE_LABEL,
  STYLE_NOTE_MAX,
  sanitizeStyleText,
  type OwnerStyleSettings,
} from "@/lib/agent/owner-style-settings";
import {
  loadMarkdownMemory, MARKDOWN_MEMORY_DOMAIN, MARKDOWN_MEMORY_SCHEMA, replaceChatMarkdownMemory,
} from "@/lib/pkm/markdown-memory";
import { insertMemoryV2Lines, isMemoryV2Markdown, readMemoryV2Page, spliceMemoryV2Page, MEMORY_V2_MAX_CHARS } from "@/lib/pkm/memory-v2";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

const VOICE = "## Voice & Pacing";
const FORMATTING = "## Formatting & Punctuation";
const LABELLED = /^\s*[-*]\s+([^:]{1,64}):\s*(.*?)\s*$/;

/** The style file with these settings in it. Unset settings leave their line out. */
export function styleFileWithSettings(body: string, settings: OwnerStyleSettings, previous: OwnerStyleSettings): string {
  const noteOf = (value: string | undefined) => sanitizeStyleText(value ?? "").slice(0, STYLE_NOTE_MAX);
  const fields = [
    { heading: VOICE, label: "Tone", names: ["tone"], value: settings.tone && OWNER_STYLE_TONE_LABEL[settings.tone] },
    { heading: VOICE, label: "Response length", names: ["response length", "length"], value: settings.length && OWNER_STYLE_LENGTH_LABEL[settings.length] },
    { heading: VOICE, label: "Language", names: ["language"], value: settings.language && OWNER_STYLE_LANGUAGE_LABEL[settings.language] },
    { heading: FORMATTING, label: "Avoid em dashes", names: ["avoid em dashes", "no em dashes"],
      value: settings.avoid_em_dashes === undefined ? undefined : settings.avoid_em_dashes ? "Yes" : "No" },
    { heading: FORMATTING, label: "Standing note", names: ["standing note", "style note"], value: noteOf(settings.owner_style_note) || undefined },
  ];
  let next = body;
  for (const { heading, label, names, value } of fields) {
    const line = value ? `- ${label}: ${value}` : null;
    let found = false;
    const lines = next.split("\n").flatMap((entry) => {
      const match = LABELLED.exec(entry);
      if (!match || !names.includes(match[1]!.trim().toLowerCase())) return [entry];
      if (label === "Standing note" && noteOf(match[2]) !== noteOf(previous.owner_style_note)) { found = true; return [entry]; }
      if (found || !line) return [];
      found = true;
      return [match[2] === value ? entry : line];
    });
    next = lines.join("\n");
    if (!found && line) next = insertMemoryV2Lines(next, [{ heading, text: line }]);
  }
  return next.trim();
}

type Projection = {
  userId: string; vaultKey: string; vaultOwnerToken: string;
  settings: OwnerStyleSettings; previous: OwnerStyleSettings;
};
const waiting = new Map<string, Projection>();
const running = new Map<string, Promise<void>>();
const ATTEMPTS = 3;

/** Best effort: chat reads Settings directly, so a file that is briefly behind changes no reply. */
export function projectStyleSettingsToFile(params: Projection): Promise<void> {
  const queued = waiting.get(params.userId);
  // Two quick saves: write the last one, measured against what the file held before the first.
  waiting.set(params.userId, queued ? { ...params, previous: queued.previous } : params);
  const active = running.get(params.userId);
  if (active) return active;
  const run = (async () => {
    for (let next = waiting.get(params.userId); next; next = waiting.get(params.userId)) {
      waiting.delete(params.userId);
      await project(next).catch(() => undefined);
    }
  })().finally(() => running.delete(params.userId));
  running.set(params.userId, run);
  return run;
}

async function project(params: Projection): Promise<void> {
  const { userId, vaultKey, vaultOwnerToken } = params;
  const access = { userId, vaultKey, vaultOwnerToken };
  const epoch = snapshotVaultSessionEpoch();
  const beforeEffect = async () => {
    if (!isVaultSessionEpochCurrent(epoch)) throw new DOMException("Vault locked before saving", "AbortError");
  };
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    await beforeEffect();
    const memory = await loadMarkdownMemory({ ...access, forceRefresh: attempt > 1 });
    // Nothing saved yet: an empty file already shows the current settings.
    if (!memory?.persisted) return;
    if (!isMemoryV2Markdown(memory.markdown)) return projectClassic(params, beforeEffect);
    const page = readMemoryV2Page(memory.markdown, "style");
    const body = styleFileWithSettings(page?.body ?? "", params.settings, params.previous);
    if (body === (page?.body ?? "").trim()) return;
    const markdown = spliceMemoryV2Page(memory.markdown, "style", body, { owner: page?.owner ?? false });
    if (markdown.length > MEMORY_V2_MAX_CHARS) return;
    // The checkpoint is unchanged, so facts still waiting from chat are kept.
    const checkpoint = memory.chatMemoryCheckpoint ?? { version: 1 as const, editGeneration: 0, conversations: {}, requests: [] };
    const saved = await replaceChatMarkdownMemory({
      ...access, markdown, expectedMarkdown: memory.markdown, expectedPersisted: true,
      expectedCheckpoint: checkpoint, checkpoint, revisionReason: "style_settings", beforeEffect,
      confirmation: { confirmedByUser: true, surface: "web", source: "pkm_memory_edited_button" },
    });
    if (saved.success) return refreshReaders(userId);
    await new Promise((resolve) => setTimeout(resolve, attempt * 500));
  }
}

/** Classic memory: the file is one stored field. An empty one already shows the current settings. */
async function projectClassic(params: Projection, beforeEffect: () => Promise<void>): Promise<void> {
  const { userId, vaultKey, vaultOwnerToken } = params;
  const memory = await loadMarkdownMemory({ userId, vaultKey, vaultOwnerToken });
  const shown = memory?.styleMarkdown ?? "";
  if (!shown.trim() || styleFileWithSettings(shown, params.settings, params.previous) === shown.trim()) return;
  const result = await PkmWriteCoordinator.saveMergedDomain({
    userId, domain: MARKDOWN_MEMORY_DOMAIN, vaultKey, vaultOwnerToken, beforeEffect,
    confirmation: { confirmedByUser: true, surface: "web", source: "pkm_memory_edited_button" },
    build: (context) => {
      const current = context.currentDomainData ?? {};
      const stored = typeof current.style_markdown === "string" ? current.style_markdown : "";
      const updatedAt = new Date().toISOString();
      return {
        domainData: { ...current, schema_version: MARKDOWN_MEMORY_SCHEMA, updated_at: updatedAt,
          ...(stored.trim() ? { style_markdown: `${styleFileWithSettings(stored, params.settings, params.previous)}\n` } : {}) },
        summary: { schema_version: MARKDOWN_MEMORY_SCHEMA, storage_mode: "encrypted_markdown", updated_at: updatedAt },
      };
    },
  });
  if (!result.success) return;
  await loadMarkdownMemory({ userId, vaultKey, vaultOwnerToken, forceRefresh: true });
  await refreshReaders(userId);
}

async function refreshReaders(userId: string): Promise<void> {
  const [{ clearCoreAgentMarkdownCache }, { clearAgentPkmContext }] = await Promise.all([
    import("@/lib/pkm/agent-core-markdown-files"), import("@/lib/agent/agent-pkm-memory"),
  ]);
  clearCoreAgentMarkdownCache(userId);
  clearAgentPkmContext(userId, { preserveMarkdown: true });
}
