export const RECEIPT_ICON_HINTS = [
  "shopping",
  "food",
  "travel",
  "transport",
  "software",
  "cloud",
  "bills",
  "health",
  "entertainment",
  "education",
  "finance",
  "home",
  "donations",
  "taxes",
  "services",
  "general",
] as const;

export type ReceiptIconHint = (typeof RECEIPT_ICON_HINTS)[number];

const ICON_HINT_SET = new Set<string>(RECEIPT_ICON_HINTS);

const FORBIDDEN_CATEGORY_RE =
  /https?:\/\/|www\.|mailto:|@|[<>]|[\x00-\x1f\x7f]|UNTRUSTED_EMAIL/i;
const ALLOWED_CATEGORY_CHARS_RE = /^[A-Za-z0-9][A-Za-z0-9 &/'+\-().,]*$/;
const HAS_ALPHA_RE = /[A-Za-z]/;
const LOWER_CONNECTORS = new Set([
  "and",
  "or",
  "of",
  "for",
  "in",
  "on",
  "to",
  "the",
  "a",
  "an",
  "by",
]);
const ACRONYMS: Record<string, string> = {
  ai: "AI",
  api: "API",
  aws: "AWS",
  b2b: "B2B",
  dns: "DNS",
  emi: "EMI",
  esim: "eSIM",
  ev: "EV",
  gcp: "GCP",
  gst: "GST",
  hoa: "HOA",
  hr: "HR",
  ios: "iOS",
  isp: "ISP",
  it: "IT",
  llm: "LLM",
  llms: "LLMs",
  macos: "macOS",
  ml: "ML",
  ott: "OTT",
  pr: "PR",
  saas: "SaaS",
  tv: "TV",
  ui: "UI",
  upi: "UPI",
  ux: "UX",
  vat: "VAT",
  vpn: "VPN",
  "wi-fi": "Wi-Fi",
  wifi: "Wi-Fi",
};

const LEGACY_CATEGORY_TO_ICON_HINT: Record<string, ReceiptIconHint> = {
  shopping: "shopping",
  food: "food",
  travel: "travel",
  transport: "transport",
  "software & subscriptions": "software",
  subscription: "software",
  "cloud & infra": "cloud",
  bills: "bills",
  uncategorized: "general",
  other: "general",
};

export function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function titleWord(word: string, index: number): string {
  const lower = word.toLowerCase();
  if (ACRONYMS[lower]) return ACRONYMS[lower]!;
  if (word === "&") return "&";
  if (index > 0 && LOWER_CONNECTORS.has(lower)) return lower;
  if (word.includes("/")) {
    return word
      .split("/")
      .map((part, partIdx) => titleWord(part, partIdx === 0 ? index : 1))
      .join("/");
  }
  if (word.includes("-")) {
    return word
      .split("-")
      .map((part) => titleWord(part, 0))
      .join("-");
  }
  if (/[A-Z]/.test(word.slice(1)) && /[a-z]/.test(word)) {
    return word;
  }
  return word ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : word;
}

export function sanitizeCategoryLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\x00/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length < 2 || cleaned.length > 40) return null;
  if (FORBIDDEN_CATEGORY_RE.test(cleaned)) return null;
  if (!ALLOWED_CATEGORY_CHARS_RE.test(cleaned) || !HAS_ALPHA_RE.test(cleaned)) return null;
  const words = cleaned.split(" ");
  const semanticWords = words.filter((word) => word !== "&");
  if (semanticWords.length < 1 || semanticWords.length > 4) return null;
  const normalized = words.map((word, index) => titleWord(word, index)).join(" ");
  return normalized.length >= 2 && normalized.length <= 40 ? normalized : null;
}

export function isValidDynamicCategory(value: unknown): value is string {
  return sanitizeCategoryLabel(value) !== null;
}

export function isReceiptIconHint(value: unknown): value is ReceiptIconHint {
  return typeof value === "string" && ICON_HINT_SET.has(value.trim().toLowerCase());
}

export function resolveReceiptIconHint(
  hint: unknown,
  category?: string | null,
): ReceiptIconHint {
  if (typeof hint === "string") {
    const normalized = hint.trim().toLowerCase();
    if (ICON_HINT_SET.has(normalized)) return normalized as ReceiptIconHint;
  }
  if (typeof category === "string" && category.trim()) {
    const legacy = LEGACY_CATEGORY_TO_ICON_HINT[category.trim().toLowerCase()];
    if (legacy) return legacy;
  }
  return "general";
}

export function merchantMonogram(merchantName: string | null | undefined): string | null {
  const cleaned = String(merchantName || "")
    .replace(/[^A-Za-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === "receipt" || lower === "uncategorized" || lower === "other") return null;
  const words = cleaned.split(" ").filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0]!.toUpperCase()}${words[1]![0]!.toUpperCase()}`;
  }
  const token = words[0]!;
  // Preserve camelCase brand initials (e.g., "LetsAimIt" -> "LA", "OpenAI" -> "OA").
  const capitals = token.match(/[A-Z]/g);
  if (capitals && capitals.length >= 2 && /[a-z]/.test(token)) {
    return `${capitals[0]}${capitals[1]}`;
  }
  return token.slice(0, 2).toUpperCase();
}
