/** Negotiate new client tools without breaking an owner's older installed pod. */
import { WIKI_TOOL_NAMES } from "@/lib/files/wiki/recall-client-tools";
import { PLAID_TOOL_NAMES } from "@/lib/finance/plaid-vault/plaid-chat-client-contract";
import { RECEIPT_TOOL_DECLARATIONS, RECEIPT_FUNCTIONS } from "@/lib/mail/receipt-analysis";
import { canonicalJson } from "./owner-pod-crypto";

const receiptNames = new Set<string>(RECEIPT_FUNCTIONS);
const clientOnlySharedWikiNames = new Set<string>(WIKI_TOOL_NAMES);
const plaidToolNames = new Set<string>(PLAID_TOOL_NAMES);
type Item = Record<string, unknown>;
const record = (value: unknown): Item =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Item) : {};

function receiptContinuation(turn: Item): boolean {
  if (Object.hasOwn(record(turn.forwardedProps), "receiptToolResults")) return true;
  return (
    Array.isArray(turn.messages) &&
    turn.messages.some((value: unknown) => {
      const message = record(value);
      return (
        receiptNames.has(String(message.name ?? "")) ||
        (Array.isArray(message.toolCalls) &&
          message.toolCalls.some((call: unknown) =>
            receiptNames.has(String(record(record(call).function).name ?? "")),
          ))
      );
    })
  );
}

export function hasPodReceiptTools(request: RequestInit): boolean {
  if (typeof request.body !== "string") return false;
  const turn = record(JSON.parse(request.body));
  return (
    receiptContinuation(turn) ||
    (Array.isArray(turn.tools) &&
      turn.tools.some((tool: unknown) =>
        receiptNames.has(String(record(tool).name ?? "")),
      ))
  );
}

const MAX_SUPPORTED_RECEIPT_TOOL_VERSION = 3 as const;
const MAX_SUPPORTED_PLAID_TOOL_VERSION = 1 as const;
const MAX_SUPPORTED_WIKI_TOOL_VERSION = 1 as const;

function assertPodChatCoreCapabilities(capabilities: Item): void {
  if (
    record(capabilities.identity).type !== "google-adk" ||
    record(capabilities.transport).streaming !== true ||
    record(capabilities.tools).clientProvided !== true
  ) {
    throw new Error("POD_CHAT_CAPABILITIES_INVALID");
  }
}

function readToolProtocolCandidate(
  capabilities: Item,
  family: "receipt" | "plaid" | "wiki",
  legacyField: "receiptToolVersion" | "plaidConnectorToolVersion" | "clientWikiRecallVersion",
): { present: boolean; value: unknown } {
  const protocols = capabilities.toolProtocols;
  if (protocols && typeof protocols === "object" && !Array.isArray(protocols)) {
    const map = protocols as Item;
    if (Object.hasOwn(map, family)) {
      return { present: true, value: map[family] };
    }
  }
  if (Object.hasOwn(capabilities, legacyField)) {
    return { present: true, value: capabilities[legacyField] };
  }
  return { present: false, value: undefined };
}

/**
 * Forward-compatible additive version negotiation with per-tool-family fault
 * isolation: valid higher integer versions clamp to the client's max supported
 * version, while malformed optional values disable only that tool family so
 * core Agent One chat (Location, Mail, Calendar) stays online.
 */
function negotiateAdditiveToolVersion(
  capabilities: Item,
  family: "receipt" | "plaid" | "wiki",
  legacyField: "receiptToolVersion" | "plaidConnectorToolVersion" | "clientWikiRecallVersion",
  maxSupported: number,
): number {
  const candidate = readToolProtocolCandidate(capabilities, family, legacyField);
  if (!candidate.present) return 0;
  const raw = candidate.value;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return Math.min(raw, maxSupported);
  }
  console.warn(
    `[pod-capabilities] Isolating malformed ${family} tool protocol advertisement; continuing core chat without ${family} tools.`,
  );
  return 0;
}

export function receiptToolVersion(value: unknown): 0 | 1 | 2 | 3 {
  const capabilities = record(value);
  assertPodChatCoreCapabilities(capabilities);
  return negotiateAdditiveToolVersion(
    capabilities,
    "receipt",
    "receiptToolVersion",
    MAX_SUPPORTED_RECEIPT_TOOL_VERSION,
  ) as 0 | 1 | 2 | 3;
}

export function admittedPodActionIds(value: unknown): ReadonlySet<string> | null {
  const capabilities = record(value);
  if (!Object.hasOwn(capabilities, "admittedActionIds")) return null;
  const raw = capabilities.admittedActionIds;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string" || !item)) {
    console.warn(
      "[pod-capabilities] Isolating malformed admittedActionIds; stripping client gateway action tools while keeping core chat online.",
    );
    return new Set<string>();
  }
  return new Set(raw);
}

export function plaidConnectorToolVersion(value: unknown): 0 | 1 {
  const capabilities = record(value);
  return negotiateAdditiveToolVersion(
    capabilities,
    "plaid",
    "plaidConnectorToolVersion",
    MAX_SUPPORTED_PLAID_TOOL_VERSION,
  ) as 0 | 1;
}

export function clientWikiRecallVersion(value: unknown): 0 | 1 {
  const capabilities = record(value);
  return negotiateAdditiveToolVersion(
    capabilities,
    "wiki",
    "clientWikiRecallVersion",
    MAX_SUPPORTED_WIKI_TOOL_VERSION,
  ) as 0 | 1;
}

function decodeActionToolId(name: string): string | null {
  if (!name.startsWith("hussh_action_")) return null;
  const encoded = name.slice("hussh_action_".length);
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const padded = encoded
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(encoded.length / 4) * 4, "=");
    return decodeURIComponent(escape(atob(padded)));
  } catch {
    return null;
  }
}

/**
 * Negotiate client-side Shared-wiki recall tools, Plaid connector client tools,
 * and newer `hussh_action_*` entries against the installed pod's capabilities.
 */
export function projectPodActionTools(
  request: RequestInit,
  admittedActionIds: ReadonlySet<string> | null | undefined,
  options?: { plaidVersion?: 0 | 1; clientWikiVersion?: 0 | 1 },
): RequestInit {
  if (typeof request.body !== "string") return request;
  const allowPlaid = options?.plaidVersion === 1;
  const allowClientWiki = options?.clientWikiVersion === 1;
  const turn = record(JSON.parse(request.body));
  const forwarded = record(turn.forwardedProps);
  const stripSharedWikiProps =
    !allowClientWiki &&
    (Object.hasOwn(forwarded, "wikiClientReady") ||
      Object.hasOwn(forwarded, "wikiHotDigest") ||
      Object.hasOwn(forwarded, "wikiToolResults"));
  const stripPlaidProps =
    !allowPlaid &&
    (Object.hasOwn(forwarded, "plaidClientReady") ||
      Object.hasOwn(forwarded, "plaidPosture") ||
      Object.hasOwn(forwarded, "plaidToolResults"));
  const tools = Array.isArray(turn.tools) ? turn.tools : null;
  const filtered = tools
    ? tools.filter((value: unknown) => {
        const tool = record(value);
        const name = String(tool.name ?? "");
        if (!allowClientWiki && clientOnlySharedWikiNames.has(name)) return false;
        if (!allowPlaid && plaidToolNames.has(name)) return false;
        if (!admittedActionIds || !name.startsWith("hussh_action_")) return true;
        const actionId = decodeActionToolId(name);
        return actionId !== null && admittedActionIds.has(actionId);
      })
    : null;
  const toolsChanged = Boolean(tools && filtered && filtered.length !== tools.length);
  if (!toolsChanged && !stripSharedWikiProps && !stripPlaidProps) return request;
  if (toolsChanged && filtered) {
    turn.tools = filtered;
  }
  if (stripSharedWikiProps || stripPlaidProps) {
    const nextForwarded = { ...forwarded };
    if (stripSharedWikiProps) {
      delete nextForwarded.wikiClientReady;
      delete nextForwarded.wikiHotDigest;
      delete nextForwarded.wikiToolResults;
    }
    if (stripPlaidProps) {
      delete nextForwarded.plaidClientReady;
      delete nextForwarded.plaidPosture;
      delete nextForwarded.plaidToolResults;
    }
    turn.forwardedProps = nextForwarded;
  }
  return { ...request, body: JSON.stringify(turn) };
}

export function projectPodReceiptTools(
  request: RequestInit,
  version: 0 | 1 | 2 | 3,
): RequestInit {
  if (version >= 1) return request;
  const turn = record(JSON.parse(String(request.body)));
  if (receiptContinuation(turn)) throw new Error("POD_RECEIPT_UPDATE_REQUIRED");
  if (!Array.isArray(turn.tools)) throw new Error("POD_CHAT_REQUEST_INVALID");
  turn.tools = turn.tools.filter((value: unknown) => {
    const tool = record(value);
    if (!receiptNames.has(String(tool.name ?? ""))) return true;
    const declaration = RECEIPT_TOOL_DECLARATIONS.find(
      (item) => item.name === tool.name,
    );
    if (!declaration || canonicalJson(tool) !== canonicalJson(declaration)) {
      throw new Error("POD_CHAT_RECEIPT_DECLARATION_INVALID");
    }
    return false;
  });
  return { ...request, body: JSON.stringify(turn) };
}
