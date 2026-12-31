"use client";

/**
 * The For you cards the owner's Private Sandbox makes from the Feed page of
 * memory.md. Owner-local doors only; the cards stay in React memory here.
 */
import { ApiService } from "@/lib/services/api-service";

export type PodForYouCard = {
  id: string;
  kind: "news" | "idea";
  title: string;
  summary: string;
  why: string;
  topic: string;
  url: string | null;
  source: string | null;
  /** The picture the story's own page names for link previews; news only. */
  image: string | null;
};

/** Why there are no cards, when there are none. "none": never made yet. */
export type PodForYouStatus = "ready" | "no_memory" | "no_feed_page" | "background_off" | "failed" | "none";

export type PodForYou = {
  status: PodForYouStatus;
  generatedAt: string | null;
  running: boolean;
  cards: PodForYouCard[];
};

const TIMEOUT_MS = 10_000;
const STATUSES = new Set<PodForYouStatus>(["ready", "no_memory", "no_feed_page", "background_off", "failed", "none"]);

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

export function readPodForYou(body: unknown): PodForYou | null {
  if (!body || typeof body !== "object") return null;
  const value = body as Record<string, unknown>;
  const status = STATUSES.has(value.status as PodForYouStatus) ? (value.status as PodForYouStatus) : "none";
  const cards: PodForYouCard[] = [];
  for (const entry of Array.isArray(value.cards) ? value.cards : []) {
    if (!entry || typeof entry !== "object") continue;
    const card = entry as Record<string, unknown>;
    const kind = card.kind === "news" || card.kind === "idea" ? card.kind : null;
    const id = text(card.id, 32);
    const title = text(card.title, 140);
    if (!kind || !id || !title) continue;
    const url = kind === "news" ? httpsUrl(card.url) : null;
    if (kind === "news" && !url) continue;
    cards.push({
      id, kind, title,
      summary: text(card.summary, 320),
      why: text(card.why, 120),
      topic: text(card.topic, 60),
      url,
      source: text(card.source, 80) || null,
      image: kind === "news" ? httpsUrl(card.image) : null,
    });
  }
  return {
    status,
    generatedAt: typeof value.generatedAt === "string" ? value.generatedAt : null,
    running: value.running === true,
    cards,
  };
}

export async function getPodForYou(isCurrent?: () => boolean): Promise<PodForYou | null> {
  const response = await ApiService.ownerPodRequest("feed/for-you", {
    method: "GET", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS),
  }, false, undefined, undefined, isCurrent);
  if (!response.ok) return null;
  return readPodForYou(await response.json().catch(() => null));
}

/** Asks for today's cards. Returns at once; the sandbox makes them in the background. */
export async function refreshPodForYou(isCurrent?: () => boolean): Promise<"fresh" | "started" | "running" | null> {
  let timezone: string | undefined;
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    timezone = undefined;
  }
  const response = await ApiService.ownerPodRequest("feed/for-you/refresh", {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(timezone ? { timezone } : {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }, false, undefined, undefined, isCurrent);
  if (!response.ok) return null;
  const state = (await response.json().catch(() => null))?.state;
  return state === "fresh" || state === "started" || state === "running" ? state : null;
}
