"use client";

import {
  DEFAULT_ONE_NAME,
  normalizeOneName,
  oneNameFromIdentity,
} from "@/lib/agent/one-name-preference";
import { saveOneName } from "@/lib/agent/one-name-preference-writer";
import {
  OWNER_STYLE_BRANCH,
  OWNER_STYLE_DOMAIN,
  OWNER_STYLE_LANGUAGE_LABEL,
  OWNER_STYLE_LENGTH_LABEL,
  OWNER_STYLE_TONE_LABEL,
  PREFERRED_NAME_MAX,
  STYLE_NOTE_MAX,
  ownerStyleFromBranch,
  ownerStyleFromIdentityDomain,
  sanitizeStyleText,
  type OwnerStyleLanguage,
  type OwnerStyleLength,
  type OwnerStyleSettings,
  type OwnerStyleTone,
} from "@/lib/agent/owner-style-settings";
import { saveOwnerStyleSettings } from "@/lib/agent/owner-style-settings-writer";
import { containsSecretSpan } from "@/lib/pkm/secret-patterns";
import { clearAgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import {
  MARKDOWN_MEMORY_DOMAIN,
  MARKDOWN_MEMORY_SCHEMA,
  MAX_MARKDOWN_MEMORY_CHARS,
  clearMarkdownMemory,
  loadMarkdownMemory,
  peekMarkdownMemory,
  replaceMarkdownMemoryDocument,
} from "@/lib/pkm/markdown-memory";
import { omitCredentialsFromMemory } from "@/lib/pkm/secret-span-guard";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { readLabelledSoulFacts } from "@/lib/pkm/soul-labelled-facts";
import { isMemoryV2CorePage, isMemoryV2Markdown, memoryV2PageHasText, readMemoryV2Page, removeMemoryV2Page, spliceMemoryV2Page, MEMORY_V2_MAX_CHARS, type MemoryV2CorePage } from "@/lib/pkm/memory-v2";
import { MEMORY_SENSITIVITY_SCHEMA, MEMORY_SENSITIVITY_SLOT, readMemorySensitivity, type MemoryPageSensitivity } from "@/lib/pkm/memory-v3";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export const CORE_AGENT_MARKDOWN_IDS = ["memory.md", "identity.md", "soul.md", "style.md"] as const;
export type CoreAgentMarkdownId = (typeof CORE_AGENT_MARKDOWN_IDS)[number];

export function isCoreAgentMarkdownId(value: string | null | undefined): value is CoreAgentMarkdownId {
  return value === "memory.md" || value === "identity.md" || value === "soul.md" || value === "style.md";
}

/** v2 page slug for each core file. */
const V2_CORE_SLUG: Record<CoreAgentMarkdownId, MemoryV2CorePage> = {
  "memory.md": "memory",
  "identity.md": "identity",
  "soul.md": "soul",
  "style.md": "style",
};

/** Nothing written yet: a blank file, or the bare headings every new private agent starts with. */
export const isUnwrittenCoreFile = (stored: string) => !memoryV2PageHasText(stored);

/** The stored text of a core file: a v2 page body, or the legacy per-file field. */
function storedCoreText(
  memory: { markdown: string; identityMarkdown?: string; soulMarkdown?: string; styleMarkdown?: string } | null | undefined,
  docId: CoreAgentMarkdownId,
): string {
  if (!memory) return "";
  if (isMemoryV2Markdown(memory.markdown)) {
    return readMemoryV2Page(memory.markdown, V2_CORE_SLUG[docId])?.body ?? "";
  }
  return docId === "memory.md"
    ? memory.markdown
    : docId === "identity.md"
      ? (memory.identityMarkdown ?? "")
      : docId === "style.md"
        ? (memory.styleMarkdown ?? "")
        : (memory.soulMarkdown ?? "");
}

export const CORE_AGENT_MARKDOWN_META: Record<
  CoreAgentMarkdownId,
  { id: CoreAgentMarkdownId; title: string; /** The file in plain words, for pickers. */ label: string; subtitle: string }
> = {
  "memory.md": {
    id: "memory.md",
    title: "memory.md",
    label: "Memory",
    subtitle: "Facts, preferences, and durable commitments.",
  },
  "identity.md": {
    id: "identity.md",
    title: "identity.md",
    label: "Identity",
    subtitle: "Your profile, preferences, and ongoing context.",
  },
  "soul.md": {
    id: "soul.md",
    title: "soul.md",
    label: "Soul",
    subtitle: "Agent persona and operating principles.",
  },
  "style.md": {
    id: "style.md",
    title: "style.md",
    label: "Style",
    subtitle: "How One formats and writes chat replies.",
  },
};

export type CoreAgentMarkdownDocument = {
  id: CoreAgentMarkdownId;
  markdown: string;
  storedMarkdown: string;
  persisted: boolean;
  isDefaultTemplate: boolean;
  updatedAt: string | null;
};

type CachedEntry = {
  ownerId: string;
  vaultEpoch: number;
  docs: Partial<Record<CoreAgentMarkdownId, CoreAgentMarkdownDocument>>;
};

const cache = new Map<string, CachedEntry>();
const listeners = new Map<string, Set<() => void>>();

function notify(userId: string): void {
  listeners.get(userId)?.forEach((listener) => listener());
}

export function subscribeCoreAgentMarkdownFiles(userId: string, listener: () => void): () => void {
  const entries = listeners.get(userId) ?? new Set<() => void>();
  entries.add(listener);
  listeners.set(userId, entries);
  return () => {
    entries.delete(listener);
    if (!entries.size) listeners.delete(userId);
  };
}

function readCachedEntry(userId: string): CachedEntry | null {
  const entry = cache.get(userId);
  if (!entry || entry.ownerId !== userId || !isVaultSessionEpochCurrent(entry.vaultEpoch)) {
    cache.delete(userId);
    return null;
  }
  return entry;
}

function writeCachedDoc(userId: string, vaultEpoch: number, doc: CoreAgentMarkdownDocument): CoreAgentMarkdownDocument {
  if (!isVaultSessionEpochCurrent(vaultEpoch)) return doc;
  const existing = readCachedEntry(userId);
  const next: CachedEntry = {
    ownerId: userId,
    vaultEpoch,
    docs: { ...(existing?.docs ?? {}), [doc.id]: doc },
  };
  cache.set(userId, next);
  notify(userId);
  return doc;
}

export function clearCoreAgentMarkdownCache(userId?: string): void {
  if (userId) {
    cache.delete(userId);
    notify(userId);
    return;
  }
  const ownerIds = [...cache.keys()];
  cache.clear();
  for (const ownerId of ownerIds) notify(ownerId);
}

/** Hints inside the starter files. They explain a section and are never the owner's own words. */
const STARTER_HINTS = {
  memory: "_Lasting details from your chats are saved here. Automatic memory capture is on by default, and you can change or remove anything._",
  facts: "_Things that stay true about you, your people and your work._",
  preferences: "_What you like, what you avoid and how you want things done._",
  commitments: "_Promises, plans and dates to keep track of._",
  identity: "_Who you are, so you never have to explain it twice. Share only what you want remembered._",
  goals: "_What you are working toward now. Mention a goal in chat or add it here._",
} as const;
const STARTER_HINT_LINES: ReadonlySet<string> = new Set(Object.values(STARTER_HINTS));

/** An owner's edit without the starter hints, so a hint is never remembered as a fact. */
function withoutStarterHints(markdown: string): string {
  const lines = markdown.split("\n");
  const kept = lines.filter((line) => !STARTER_HINT_LINES.has(line.trim()));
  return kept.length === lines.length ? markdown : kept.join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * Starter text for a Core File the owner has not written yet. It explains what
 * the agent is for and states nothing about the owner. It is shown, never stored.
 * The agent serves the same words from `core_files_tools.py`.
 */
export function defaultCoreAgentMarkdown(
  id: CoreAgentMarkdownId,
  options?: {
    memoryMarkdown?: string;
    styleSettings?: OwnerStyleSettings;
    agentName?: string | null;
    timezone?: string;
  },
): string {
  const resolvedAgentName =
    normalizeOneName(options?.agentName ?? "") ||
    normalizeOneName(options?.styleSettings?.agent_name ?? "") ||
    DEFAULT_ONE_NAME;

  if (id === "memory.md") {
    return `# Memory

${STARTER_HINTS.memory}

## Facts
${STARTER_HINTS.facts}

## Preferences
${STARTER_HINTS.preferences}

## Commitments
${STARTER_HINTS.commitments}
`;
  }

  if (id === "identity.md") {
    const facts = readLabelledSoulFacts(options?.memoryMarkdown ?? "");
    const factEntries = Array.from(facts.values());
    const findFact = (label: string) =>
      factEntries.find((entry) => entry.label.toLowerCase() === label.toLowerCase())?.value ?? "";
    const rawPreferred =
      options?.styleSettings?.preferred_name?.trim() || findFact("Preferred name") || "";
    const preferredName =
      rawPreferred &&
      rawPreferred.toLowerCase() !== resolvedAgentName.toLowerCase()
        ? rawPreferred
        : "Not set";
    const legalName = findFact("Legal name") || "Not set";
    const timezone =
      options?.timezone?.trim() ||
      (typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "") ||
      "UTC";
    return `# Identity

${STARTER_HINTS.identity}

## Owner Profile
- Preferred name: ${preferredName}
- Legal name: ${legalName}
- Timezone: ${timezone}

## Context & Work
- Role / focus: Not set

## Current Goals
${STARTER_HINTS.goals}
`;
  }

  const style = options?.styleSettings;
  const tone = style?.tone ? OWNER_STYLE_TONE_LABEL[style.tone] : "Warm";
  const length = style?.length ? OWNER_STYLE_LENGTH_LABEL[style.length] : "Balanced";
  const language = style?.language ? OWNER_STYLE_LANGUAGE_LABEL[style.language] : "Automatic";
  const avoidEmDashes = style?.avoid_em_dashes === false ? "No" : "Yes";
  const extraStyle = style?.owner_style_note?.trim() ? `\n- Standing note: ${style.owner_style_note.trim()}` : "";

  if (id === "style.md") {
    const standingLine = style?.owner_style_note?.trim()
      ? style.owner_style_note.trim()
      : "Open longer briefs with a short executive synthesis, then the governing principles, then the detail in tables with bold lead-ins and labeled links. End with next steps in order.";
    return `# Style

## Voice & Pacing
- Tone: ${tone}
- Response length: ${length}
- Language: ${language}

## Formatting & Punctuation
- Avoid em dashes: ${avoidEmDashes}
- Standing note: ${standingLine}

## Styling Core
- Default base: Answer first, reasons next, detail last.
- Personalization wins: Your tone, length, language, punctuation and edits here always override this base.

## Notes
- Supported tones: Direct, Warm, Casual, Formal, Executive.
- Supported lengths: Short, Balanced, Detailed.
- These choices change how your agent writes and speaks. They never change your privacy or approval rules.
`;
  }

  return `# Soul

## Persona
You are ${resolvedAgentName}, a discreet, loyal personal agent working exclusively for the person whose life you touch.
- Agent name: ${resolvedAgentName}

## Purpose
- Help your owner think clearly, remember what matters and finish what they start.
- Stay on their side. If something is not in their interest, say so plainly.
- Check what you already know before you ask. Then ask one short question.

## Craft & Helpfulness
- Lead with the answer. Give longer briefs a short executive synthesis, the governing principles behind it, then the detail and next steps.
- Skip filler, disclaimers and anything a card on screen already shows.
- This is a starting point. Tone, length, language and standing preferences in style.md always override it.

## Voice & Style
- Tone: ${tone}
- Response length: ${length}
- Language: ${language}${extraStyle}

## Operating Principles
- Protect your owner's privacy. Share nothing without their permission.
- Act on what they ask for. Check first before anything else that sends, shares, spends or cannot be undone.
- Say what you checked and what you did not. Never call something done until it is.
- Do what helps, then stop.
`;
}

function parseBulletFields(markdown: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^\s*[-*]\s+([^:]{1,64}):\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const key = match[1]!.trim().toLowerCase();
    const val = match[2]!.trim();
    if (key && val) fields[key] = val;
  }
  return fields;
}

function lookupEnumByLabel<T extends string>(
  labels: Record<T, string>,
  raw: string | undefined,
): T | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  for (const [code, label] of Object.entries(labels) as Array<[T, string]>) {
    if (code.toLowerCase() === normalized || label.toLowerCase() === normalized) {
      return code;
    }
  }
  return undefined;
}

function parseBooleanField(raw: string | undefined): boolean | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (["yes", "true", "on", "1", "avoid", "enabled"].includes(normalized)) return true;
  if (["no", "false", "off", "0", "allow", "disabled"].includes(normalized)) return false;
  return undefined;
}

async function syncClosedStyleChannelFromMarkdown(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  docId: "identity.md" | "soul.md" | "style.md";
  markdown: string;
}): Promise<void> {
  const fields = parseBulletFields(params.markdown);
  const existingSnapshot = await PkmDomainResourceService.getStaleFirst({
    userId: params.userId,
    domain: OWNER_STYLE_DOMAIN,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    forceRefresh: false,
    backgroundRefresh: false,
  }).catch(() => null);
  const base = existingSnapshot
    ? ownerStyleFromBranch(existingSnapshot.data?.[OWNER_STYLE_BRANCH])
    : {};
  const existingAgentName = existingSnapshot ? oneNameFromIdentity(existingSnapshot.data) : null;
  const next: OwnerStyleSettings = { ...base };
  let changed = false;

  if (params.docId === "identity.md") {
    const rawName = fields["preferred name"];
    if (rawName && rawName.toLowerCase() !== "not set") {
      const cleanName = sanitizeStyleText(rawName).slice(0, PREFERRED_NAME_MAX);
      if (cleanName && !containsSecretSpan(cleanName) && cleanName !== base.preferred_name) {
        next.preferred_name = cleanName;
        changed = true;
      }
    }
  }

  if (params.docId === "soul.md") {
    const rawAgentName = fields["agent name"];
    if (rawAgentName) {
      const normalizedAgent = normalizeOneName(rawAgentName);
      if (normalizedAgent && normalizedAgent !== (existingAgentName ?? DEFAULT_ONE_NAME)) {
        await saveOneName({
          userId: params.userId,
          vaultKey: params.vaultKey,
          vaultOwnerToken: params.vaultOwnerToken,
          name: normalizedAgent,
          surface: "web",
          isCurrent: () => true,
        }).catch(() => false);
      }
    }
  }

  if (params.docId === "soul.md" || params.docId === "style.md") {
    const tone = lookupEnumByLabel<OwnerStyleTone>(OWNER_STYLE_TONE_LABEL, fields["tone"]);
    if (tone && tone !== base.tone) {
      next.tone = tone;
      changed = true;
    }
    const length = lookupEnumByLabel<OwnerStyleLength>(OWNER_STYLE_LENGTH_LABEL, fields["response length"] ?? fields["length"]);
    if (length && length !== base.length) {
      next.length = length;
      changed = true;
    }
    const language = lookupEnumByLabel<OwnerStyleLanguage>(OWNER_STYLE_LANGUAGE_LABEL, fields["language"]);
    if (language && language !== base.language) {
      next.language = language;
      changed = true;
    }
    const avoidEm = parseBooleanField(fields["avoid em dashes"] ?? fields["no em dashes"]);
    if (avoidEm !== undefined && avoidEm !== base.avoid_em_dashes) {
      next.avoid_em_dashes = avoidEm;
      changed = true;
    }
    const rawNote = fields["standing note"] ?? fields["style note"] ?? fields["formatting"];
    if (rawNote) {
      const cleanNote = sanitizeStyleText(rawNote).slice(0, STYLE_NOTE_MAX);
      if (cleanNote && !containsSecretSpan(cleanNote) && cleanNote !== base.owner_style_note) {
        next.owner_style_note = cleanNote;
        changed = true;
      }
    }
  }

  if (!changed) return;
  await saveOwnerStyleSettings({
    userId: params.userId,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    settings: next,
    updateStyleFile: params.docId !== "style.md",
  }).catch(() => false);
}

export function peekCoreAgentMarkdownFile(
  userId: string | null | undefined,
  docId: CoreAgentMarkdownId,
): CoreAgentMarkdownDocument | null {
  if (!userId) return null;
  const cached = readCachedEntry(userId)?.docs[docId];
  if (cached) return cached;
  const memory = peekMarkdownMemory(userId);
  if (!memory) return null;
  const stored = storedCoreText(memory, docId);
  if (isUnwrittenCoreFile(stored)) return null;
  return {
    id: docId,
    markdown: stored,
    storedMarkdown: stored,
    persisted: docId === "memory.md" ? memory.persisted : Boolean(stored.trim()),
    isDefaultTemplate: false,
    updatedAt: memory.updatedAt,
  };
}

export async function loadCoreAgentMarkdownFile(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  docId: CoreAgentMarkdownId;
  forceRefresh?: boolean;
  allowCloudDuringLocalWorkspace?: boolean;
}): Promise<CoreAgentMarkdownDocument> {
  const epoch = snapshotVaultSessionEpoch();
  if (!params.forceRefresh) {
    const warm = peekCoreAgentMarkdownFile(params.userId, params.docId);
    if (warm && !warm.isDefaultTemplate) return warm;
  }

  const [memory, styleSnapshot] = await Promise.all([
    loadMarkdownMemory({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      forceRefresh: params.forceRefresh,
      allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
    }),
    params.docId === "memory.md"
      ? Promise.resolve(null)
      : PkmDomainResourceService.getStaleFirst({
          userId: params.userId,
          domain: OWNER_STYLE_DOMAIN,
          vaultKey: params.vaultKey,
          vaultOwnerToken: params.vaultOwnerToken,
          forceRefresh: false,
          backgroundRefresh: false,
          allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
        }).catch(() => null),
  ]);

  if (!isVaultSessionEpochCurrent(epoch)) {
    throw new DOMException("Vault locked while loading agent markdown file", "AbortError");
  }

  const stored = storedCoreText(memory, params.docId);

  const styleSettings = styleSnapshot
    ? ownerStyleFromIdentityDomain(styleSnapshot.data)
    : undefined;
  const agentName = styleSnapshot ? oneNameFromIdentity(styleSnapshot.data) : null;

  const isDefaultTemplate = isUnwrittenCoreFile(stored);
  const markdown = isDefaultTemplate
    ? defaultCoreAgentMarkdown(params.docId, {
        memoryMarkdown: memory?.markdown ?? "",
        styleSettings,
        agentName,
      })
    : stored;

  const doc: CoreAgentMarkdownDocument = {
    id: params.docId,
    markdown,
    storedMarkdown: stored,
    persisted: params.docId === "memory.md" ? Boolean(memory?.persisted) : Boolean(stored.trim()),
    isDefaultTemplate,
    updatedAt: memory?.updatedAt ?? null,
  };
  return writeCachedDoc(params.userId, epoch, doc);
}

/**
 * v2: the owner's hand edit of one page of the single memory.md. Replaces only
 * that page and marks it owner-written. Emptying a non-core page removes it.
 */
export async function saveMemoryPage(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  slug: string;
  markdown: string;
  expectedStoredMarkdown: string;
  beforeEffect: () => Promise<void>;
  privacyLevel?: MemoryPageSensitivity;
  allowCloudDuringLocalWorkspace?: boolean;
}): Promise<{ success: boolean; conflict?: boolean; message?: string }> {
  const access = {
    userId: params.userId,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
  };
  const name = `${params.slug}.md`;
  const memory = await loadMarkdownMemory(access).catch(() => null);
  if (!memory || !isMemoryV2Markdown(memory.markdown)) {
    return { success: false, message: "Unlock your vault to reopen memory.md." };
  }
  const page = readMemoryV2Page(memory.markdown, params.slug);
  if ((page?.body ?? "").trim() !== params.expectedStoredMarkdown.trim()) {
    return {
      success: false,
      conflict: true,
      message: `${name} changed while you were editing. Reload the latest version before saving.`,
    };
  }
  const body = withoutStarterHints(omitCredentialsFromMemory(params.markdown)).trim();
  const next = body || isMemoryV2CorePage(params.slug)
    ? spliceMemoryV2Page(memory.markdown, params.slug, body, { owner: true })
    : removeMemoryV2Page(memory.markdown, params.slug);
  if (next.length > MEMORY_V2_MAX_CHARS) {
    return { success: false, message: "Memory is full. Shorten a page before saving." };
  }
  const saved = await replaceMarkdownMemoryDocument({
    ...access,
    markdown: next,
    expectedMarkdown: memory.markdown,
    expectedPersisted: memory.persisted,
    beforeEffect: params.beforeEffect,
    corePagePrivacy: params.privacyLevel ? { [params.slug]: params.privacyLevel } : undefined,
  });
  if (!saved.success) return { success: false, conflict: saved.conflict, message: saved.message };
  await syncStyleFromMemoryV2({
    ...access,
    previousMarkdown: memory.markdown,
    markdown: next,
    changedPages: [params.slug],
  });
  clearAgentPkmContext(params.userId, { preserveMarkdown: true });
  clearCoreAgentMarkdownCache(params.userId);
  return { success: true };
}

export async function saveCoreAgentMarkdownFile(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  docId: CoreAgentMarkdownId;
  markdown: string;
  expectedStoredMarkdown: string;
  expectedPersisted: boolean;
  beforeEffect: () => Promise<void>;
  privacyLevel?: MemoryPageSensitivity;
  allowCloudDuringLocalWorkspace?: boolean;
}): Promise<{ success: boolean; conflict?: boolean; document?: CoreAgentMarkdownDocument; message?: string }> {
  const epoch = snapshotVaultSessionEpoch();
  const sanitized = withoutStarterHints(omitCredentialsFromMemory(params.markdown)).trimEnd();
  const nextMarkdown = sanitized.trim() ? `${sanitized}\n` : "";

  if (nextMarkdown.length > MAX_MARKDOWN_MEMORY_CHARS) {
    return {
      success: false,
      message: `${params.docId} is too long. Shorten it before saving.`,
    };
  }

  // v2: core files are pages of the single memory.md. An owner edit replaces
  // only that page and marks it owner-authored.
  const memoryNow = await loadMarkdownMemory({
    userId: params.userId,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
  }).catch(() => null);
  if (memoryNow && isMemoryV2Markdown(memoryNow.markdown)) {
    const saved = await saveMemoryPage({
      ...params,
      slug: V2_CORE_SLUG[params.docId],
      markdown: nextMarkdown,
      privacyLevel: params.privacyLevel,
      allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
    });
    if (!saved.success) return saved;
    const doc: CoreAgentMarkdownDocument = {
      id: params.docId,
      markdown: nextMarkdown,
      storedMarkdown: nextMarkdown,
      persisted: true,
      isDefaultTemplate: false,
      updatedAt: peekMarkdownMemory(params.userId)?.updatedAt ?? new Date().toISOString(),
    };
    writeCachedDoc(params.userId, epoch, doc);
    return { success: true, document: doc };
  }

  if (params.docId === "memory.md") {
    const result = await replaceMarkdownMemoryDocument({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      markdown: nextMarkdown,
      expectedMarkdown: params.expectedStoredMarkdown,
      expectedPersisted: params.expectedPersisted,
      beforeEffect: params.beforeEffect,
      corePagePrivacy: params.privacyLevel ? { memory: params.privacyLevel } : undefined,
      allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
    });
    if (!result.success) {
      return {
        success: false,
        conflict: result.conflict,
        message: result.message,
      };
    }
    const savedText = result.markdown ?? nextMarkdown;
    const isDefaultTemplate = !savedText.trim();
    const doc: CoreAgentMarkdownDocument = {
      id: "memory.md",
      markdown: isDefaultTemplate ? defaultCoreAgentMarkdown("memory.md") : savedText,
      storedMarkdown: savedText,
      persisted: true,
      isDefaultTemplate,
      updatedAt: peekMarkdownMemory(params.userId)?.updatedAt ?? new Date().toISOString(),
    };
    writeCachedDoc(params.userId, epoch, doc);
    clearAgentPkmContext(params.userId, { preserveMarkdown: true });
    return { success: true, document: doc };
  }

  const fieldName =
    params.docId === "identity.md"
      ? "identity_markdown"
      : params.docId === "style.md"
        ? "style_markdown"
        : "soul_markdown";
  let conflict = false;
  const result = await PkmWriteCoordinator.savePreparedDomain({
    userId: params.userId,
    domain: MARKDOWN_MEMORY_DOMAIN,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    confirmation: {
      confirmedByUser: true,
      surface: "web",
      source: "pkm_memory_edited_button",
    },
    beforeEffect: params.beforeEffect,
    mayPublish: () => isVaultSessionEpochCurrent(epoch),
    allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
    build: (context) => {
      const current =
        context.currentDomainData && typeof context.currentDomainData === "object"
          ? context.currentDomainData
          : {};
      const currentValue = typeof current[fieldName] === "string" ? String(current[fieldName]) : "";
      if (currentValue !== params.expectedStoredMarkdown) {
        conflict = true;
        throw new Error(`${params.docId} changed while you were editing.`);
      }
      const existingMemory = typeof current.markdown === "string" ? current.markdown : "";
      const updatedAt = new Date().toISOString();
      const slug = V2_CORE_SLUG[params.docId];
      const existingSensitivity = readMemorySensitivity(current[MEMORY_SENSITIVITY_SLOT]);
      const sensitivityPages = params.privacyLevel
        ? {
            ...(existingSensitivity?.pages ?? {}),
            [slug]:
              existingSensitivity?.pages[slug] === "private" || params.privacyLevel === "private"
                ? ("private" as const)
                : ("standard" as const),
          }
        : undefined;
      return {
        domainData: {
          ...current,
          schema_version: MARKDOWN_MEMORY_SCHEMA,
          markdown: existingMemory,
          [fieldName]: nextMarkdown,
          ...(sensitivityPages
            ? {
                [MEMORY_SENSITIVITY_SLOT]: {
                  schema_version: MEMORY_SENSITIVITY_SCHEMA,
                  pages: sensitivityPages,
                },
              }
            : {}),
          updated_at: updatedAt,
        },
        summary: {
          schema_version: MARKDOWN_MEMORY_SCHEMA,
          storage_mode: "encrypted_markdown",
          character_count: existingMemory.length + nextMarkdown.length,
          updated_at: updatedAt,
        },
      };
    },
  });

  if (conflict) {
    return {
      success: false,
      conflict: true,
      message: `${params.docId} changed while you were editing. Reload the latest version before saving.`,
    };
  }
  if (!result.success) {
    return { success: false, message: result.message ?? `Could not save ${params.docId}.` };
  }
  await params.beforeEffect();
  if (!isVaultSessionEpochCurrent(epoch)) {
    return { success: false, message: "Unlock your vault to save agent markdown files." };
  }

  clearMarkdownMemory(params.userId);
  await syncClosedStyleChannelFromMarkdown({
    userId: params.userId,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    docId: params.docId,
    markdown: nextMarkdown,
  });
  await loadMarkdownMemory({
    userId: params.userId,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    forceRefresh: true,
    allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
  }).catch(() => null);
  clearAgentPkmContext(params.userId, { preserveMarkdown: true });

  const isDefaultTemplate = !nextMarkdown.trim();
  const doc: CoreAgentMarkdownDocument = {
    id: params.docId,
    markdown: isDefaultTemplate ? defaultCoreAgentMarkdown(params.docId) : nextMarkdown,
    storedMarkdown: nextMarkdown,
    persisted: true,
    isDefaultTemplate,
    updatedAt: result.updatedAt ?? new Date().toISOString(),
  };
  writeCachedDoc(params.userId, epoch, doc);
  return { success: true, document: doc };
}

/**
 * v2: after the LLM saves a new memory.md, carry explicit "- Label: value"
 * bullets from the identity, soul and style pages into the closed style settings, so
 * "be shorter" said in chat changes how One replies. Only lines that are new or
 * changed sync, so an unrelated edit never undoes a choice made in Settings.
 */
export async function syncStyleFromMemoryV2(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  previousMarkdown: string;
  markdown: string;
  changedPages: readonly string[];
}): Promise<void> {
  for (const slug of ["identity", "soul", "style"] as const) {
    if (!params.changedPages.includes(slug)) continue;
    const page = readMemoryV2Page(params.markdown, slug);
    if (!page?.body.trim()) continue;
    const before = new Set((readMemoryV2Page(params.previousMarkdown, slug)?.body ?? "").split("\n").map((line) => line.trim()));
    const changed = page.body.split("\n").filter((line) => !before.has(line.trim())).join("\n");
    if (!changed.trim()) continue;
    await syncClosedStyleChannelFromMarkdown({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      docId: `${slug}.md`,
      markdown: changed,
    }).catch(() => undefined);
  }
}
