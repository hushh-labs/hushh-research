import type { MailRow } from "@/lib/agent/mail-rows";

/** Only authored metadata may leave the read result boundary. No provider text or URLs. */
export const CONNECTOR_READ_EXPERIENCE_TYPE = "one.connector_read.v1" as const;
export type DriveOwnerCompileWindow = {
  start_date: string;
  end_date: string;
  timezone: string;
};

export function driveOwnerCompileKey(query: string, window: DriveOwnerCompileWindow): string {
  return JSON.stringify([query, window.start_date, window.end_date, window.timezone]);
}
const STATUSES = [
  "ok", "input_required", "connect_required", "reconnect_required", "connection_changed",
  "permission_denied", "source_changed", "response_too_large", "invalid_argument", "unavailable",
] as const;

const MAIL_TRUNCATION_REASONS = [
  "more_pages", "failed_reads", "shortened_body", "incomplete_attachment_inventory",
  "source_limit", "attachment_unresolved",
] as const;
type MailTruncationReason = (typeof MAIL_TRUNCATION_REASONS)[number];

function isMailTruncationReason(value: unknown): value is MailTruncationReason {
  return MAIL_TRUNCATION_REASONS.some(reason => reason === value);
}

export type LiveMailSource = {
  ordinal: number;
  sourceRef: string;
  sender: string;
  subject: string;
  snippet?: string;
  receivedAt: string | null;
  unread: boolean;
  hasBody: boolean;
  attachments: string[];
  accountEmail?: string;
  threadId?: string;
  gmailUrl?: string;
};

export type ConnectorReadExperience = {
  type: typeof CONNECTOR_READ_EXPERIENCE_TYPE;
  connector: "mail" | "drive";
  status: (typeof STATUSES)[number];
  sourceRefs: string[];
  truncated: boolean;
  metadataOnly: boolean;
  truncationReasons?: MailTruncationReason[];
  /** Ephemeral display rows for live Mail turns only; stripped before persistence. */
  liveSources?: LiveMailSource[];
  /** Where each numbered email opens in One. Live turns only, like the rows above. */
  mailRows?: MailRow[];
  sourcePages?: (number | null)[];
  backgroundSearchAvailable?: boolean;
  backgroundSearchQuery?: string;
  /** The owner may explicitly compile this bounded title/date result in chat. */
  ownerCompileAvailable?: boolean;
  /** Canonical owner query validated by the Drive listing parser. */
  ownerCompileQuery?: string;
  /** Fixed discovery window; compiling later must not slide the date range. */
  ownerCompileWindow?: DriveOwnerCompileWindow;
};

export function connectorReadNeedsConnection(status: ConnectorReadExperience["status"]): boolean {
  return status === "connect_required" || status === "reconnect_required" || status === "permission_denied";
}

export const WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE =
  "one.workspace_connector_setup.v1" as const;

export type WorkspaceConnectorProvider =
  | "drive"
  | "gmail"
  | "calendar"
  | "custom"
  | "plaid"
  | "stripe";

export type WorkspaceConnectorSetupExperience = {
  type: typeof WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE;
  provider: WorkspaceConnectorProvider;
  status: "connect_required" | "manage_available";
  saved?: Array<{ id: string; name: string; status: "saved" | "disabled" | "reconnect_needed" }>;
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function parseRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return record(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return record(value);
}

/**
 * Project only the authenticated tool's explicit missing-grant state into a
 * provider-specific setup card. Provider data never authorizes the connection
 * or starts OAuth; the person must tap through the existing connector UI.
 */
export function parseWorkspaceConnectorSetup(
  toolName: string,
  value: unknown,
  toolArguments?: unknown,
): WorkspaceConnectorSetupExperience | null {
  if (toolName === "inspect_private_connectors") {
    const outer = parseRecord(value);
    const result = outer && (typeof outer.status === "string" ? outer : [outer.result, outer.content, outer.data]
      .map(parseRecord)
      .find((candidate) => candidate?.status) ?? outer);
    const saved = parseSavedConnectors(result?.saved);
    return result?.status === "setup_available" && result.provider === "custom"
      ? {
        type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE,
        provider: "custom",
        status: "manage_available",
        ...(saved ? { saved } : {}),
      }
      : null;
  }
  if (toolName === "manage_connector") {
    const outer = parseRecord(value);
    if (!outer) return null;
    const result = [outer.result, outer.content, outer.data]
      .map(parseRecord)
      .find((candidate) => candidate?.status) ?? outer;
    const rawStatus = String(result.status || "");
    const setupStatus: WorkspaceConnectorSetupExperience["status"] | null =
      rawStatus === "connect_required" || rawStatus === "permission_required"
        ? "connect_required"
        : ["manage_available", "api_available", "ok", "setup_available"].includes(rawStatus)
          ? "manage_available"
          : null;
    if (!setupStatus) return null;
    const args = parseRecord(toolArguments);
    const resultProvider = result.provider;
    const argumentProvider = args?.provider;
    if (resultProvider && argumentProvider && resultProvider !== argumentProvider) {
      return null;
    }
    const provider = resultProvider ?? argumentProvider;
    if (
      provider !== "plaid" &&
      provider !== "stripe" &&
      provider !== "drive" &&
      provider !== "gmail" &&
      provider !== "calendar" &&
      provider !== "custom"
    ) {
      return null;
    }
    if (provider === "custom") {
      const saved = parseSavedConnectors(result.saved);
      return {
        type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE,
        provider: "custom",
        status: "manage_available",
        ...(saved ? { saved } : {}),
      };
    }
    return {
      type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE,
      provider,
      status: setupStatus,
    };
  }
  if (toolName !== "discover_workspace_tools" && toolName !== "read_workspace_tool") {
    return null;
  }

  const outer = parseRecord(value);
  if (!outer) return null;
  const result = [outer.result, outer.content, outer.data]
    .map(parseRecord)
    .find((candidate) => candidate?.status) ?? outer;
  if (result.status !== "permission_required" &&
    !(toolName === "discover_workspace_tools" && ["api_available", "ok"].includes(String(result.status)))) return null;

  const args = parseRecord(toolArguments);
  const resultProvider = result.provider;
  const argumentProvider = args?.provider;
  if (resultProvider && argumentProvider && resultProvider !== argumentProvider) {
    return null;
  }
  const provider = resultProvider ?? argumentProvider;
  if (provider !== "drive" && provider !== "gmail" && provider !== "calendar") {
    return null;
  }

  return {
    type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE,
    provider,
    status: result.status === "permission_required" ? "connect_required" : "manage_available",
  };
}

type SavedConnector = NonNullable<WorkspaceConnectorSetupExperience["saved"]>[number];

function parseSavedConnectors(value: unknown): SavedConnector[] | null {
  if (!Array.isArray(value) || value.length > 32) return null;
  const saved = value.map((raw) => {
    const item = record(raw);
    return item && typeof item.id === "string" && /^custom_[a-f0-9]{32}$/.test(item.id) &&
      typeof item.name === "string" && item.name.trim().length > 0 && item.name.length <= 100 &&
      !/[\x00-\x1f\x7f]/.test(item.name) &&
      ["saved", "disabled", "reconnect_needed"].includes(String(item.status))
      ? { id: item.id, name: item.name, status: item.status as SavedConnector["status"] }
      : null;
  });
  return saved.every(Boolean) && saved.length ? saved as SavedConnector[] : null;
}

/**
 * Restore a connect/manage card from the server's bound history descriptor.
 * Only a provider enum, a setup status and validated saved-connector labels
 * are accepted; the card still reads the current connection before acting.
 */
export function parseWorkspaceConnectorSetupDescriptor(
  content: unknown,
): WorkspaceConnectorSetupExperience | null {
  const input = parseRecord(content);
  const provider = input?.provider;
  const status = input?.status;
  if (provider === "custom") {
    if (status !== "manage_available") return null;
    const saved = parseSavedConnectors(input?.saved);
    return { type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE, provider, status, ...(saved ? { saved } : {}) };
  }
  if (
    provider !== "drive" &&
    provider !== "gmail" &&
    provider !== "calendar" &&
    provider !== "plaid" &&
    provider !== "stripe"
  ) {
    return null;
  }
  if (status !== "connect_required" && status !== "manage_available") return null;
  return { type: WORKSPACE_CONNECTOR_SETUP_EXPERIENCE_TYPE, provider, status };
}

function utcDay(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const milliseconds = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().slice(0, 10) === value
    ? milliseconds : null;
}

export function parseDriveOwnerCompileWindow(value: unknown): DriveOwnerCompileWindow | null {
  const input = record(value);
  if (!input || Object.keys(input).length !== 3 ||
    Object.keys(input).some(key => !["start_date", "end_date", "timezone"].includes(key))) return null;
  const start = utcDay(input.start_date);
  const end = utcDay(input.end_date);
  if (start === null || end === null || end < start || end - start > 30 * 86_400_000 ||
    typeof input.timezone !== "string" || input.timezone.length > 64 ||
    !/^[A-Za-z0-9_+\/-]+$/.test(input.timezone)) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: input.timezone });
  } catch {
    return null;
  }
  return input as DriveOwnerCompileWindow;
}

export function parseLiveMailSources(value: unknown): LiveMailSource[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parsed: LiveMailSource[] = [];
  const seen = new Set<string>();
  for (const raw of value.slice(0, 15)) {
    const item = record(raw);
    if (!item) continue;
    const ordinal = typeof item.ordinal === "number" && Number.isInteger(item.ordinal) &&
      item.ordinal >= 1 && item.ordinal <= 25 ? item.ordinal : null;
    const sourceRef = typeof item.source_ref === "string" &&
      /^mail:(?:[1-9]|1[0-9]|2[0-5])$/.test(item.source_ref) ? item.source_ref : null;
    const sender = typeof item.sender === "string"
      ? item.sender.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 120) : "";
    const subject = typeof item.subject === "string"
      ? item.subject.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 180) : "";
    if (ordinal === null || !sourceRef || seen.has(sourceRef) || !sender || !subject) continue;
    seen.add(sourceRef);
    const receivedAt = typeof item.received_at === "string" && item.received_at.length <= 64
      ? item.received_at : null;
    const attachments = Array.isArray(item.attachments)
      ? item.attachments
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 4)
      : [];
    const accountEmail =
      typeof item.account_email === "string" && item.account_email.trim().length > 0
        ? item.account_email.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 120)
        : undefined;
    const snippet =
      typeof item.snippet === "string" && item.snippet.trim().length > 0
        ? item.snippet.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 220)
        : undefined;
    const threadId =
      typeof item.thread_id === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(item.thread_id.trim())
        ? item.thread_id.trim()
        : undefined;
    const rawGmailUrl =
      typeof item.gmail_url === "string" ? item.gmail_url.trim()
        : typeof item.open_url === "string" ? item.open_url.trim() : "";
    const gmailUrl =
      /^https:\/\/mail\.google\.com\/mail\/[^\s"'<>]+$/i.test(rawGmailUrl)
        ? rawGmailUrl
        : threadId
          ? accountEmail
            ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(accountEmail)}#all/${encodeURIComponent(threadId)}`
            : `https://mail.google.com/mail/#all/${encodeURIComponent(threadId)}`
          : undefined;
    parsed.push({
      ordinal,
      sourceRef,
      sender,
      subject,
      ...(snippet ? { snippet } : {}),
      receivedAt,
      unread: item.unread === true,
      hasBody: item.has_body === true,
      attachments,
      ...(accountEmail ? { accountEmail } : {}),
      ...(threadId ? { threadId } : {}),
      ...(gmailUrl ? { gmailUrl } : {}),
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

export function parseConnectorReadReceipt(value: unknown): ConnectorReadExperience | null {
  const input = record(value);
  if (!input || Object.keys(input).some((key) => ![
    "schema_version", "connector", "status", "sources", "truncated", "metadata_only",
    "truncation_reasons",
    "owner_compile_available", "owner_compile_query", "owner_compile_window",
    "background_search_available", "background_search_query",
  ].includes(key))) return null;
  const backgroundQuery = input.background_search_query;
  // A malformed optional continuation must not erase otherwise valid search
  // results. It can only remove the action. Newlines/tabs are literal user text.
  const validBackgroundSearch = input.background_search_available === true &&
    typeof backgroundQuery === "string" && backgroundQuery.trim().length > 0 &&
    new TextEncoder().encode(backgroundQuery).byteLength <= 2048 &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(backgroundQuery) &&
    input.connector === "drive" && input.status === "ok" &&
    input.metadata_only === true && input.truncated === true;
  const ownerCompileQuery = input.owner_compile_query;
  const ownerCompileWindow = input.owner_compile_window;
  const validOwnerQuery = typeof ownerCompileQuery === "string" &&
    ownerCompileQuery === ownerCompileQuery.trim() &&
    ownerCompileQuery.length > 0 &&
    new TextEncoder().encode(ownerCompileQuery).byteLength <= 2_048 &&
    !/[\x00-\x1f\x7f]/.test(ownerCompileQuery);
  const validWindow = parseDriveOwnerCompileWindow(ownerCompileWindow);
  if (input.schema_version !== "specialist_read.v1" || !["mail", "drive"].includes(input.connector as string) ||
    !STATUSES.includes(input.status as ConnectorReadExperience["status"]) ||
    typeof input.metadata_only !== "boolean" ||
    typeof input.truncated !== "boolean" ||
    !Array.isArray(input.sources) || input.sources.length > 60 ||
    (input.owner_compile_available !== undefined &&
      typeof input.owner_compile_available !== "boolean") ||
    (ownerCompileQuery != null &&
      (!validOwnerQuery || input.owner_compile_available !== true)) ||
    (ownerCompileWindow != null &&
      (!validWindow || input.owner_compile_available !== true)) ||
    ((ownerCompileQuery == null) !== (ownerCompileWindow == null)) ||
    (input.owner_compile_available === true &&
      (input.connector !== "drive" || input.status !== "ok" || input.metadata_only !== true))) return null;
  const reasons = input.truncation_reasons;
  if (reasons != null && (!Array.isArray(reasons) ||
      reasons.length > MAIL_TRUNCATION_REASONS.length ||
      !reasons.every(isMailTruncationReason) ||
      new Set(reasons).size !== reasons.length ||
      (reasons.length > 0 && (input.connector !== "mail" || !input.truncated)))) return null;
  const refs: string[] = [];
  const pages: (number | null)[] = [];
  for (const value of input.sources) {
    const source = record(value);
    if (!source || Object.keys(source).some((key) => !["source_ref", "kind", "label", "page"].includes(key)) ||
      typeof source.source_ref !== "string") return null;
    if (input.connector === "mail") {
      // A text read may include metadata matches and attachment-only evidence.
      const validKind = source.kind === "metadata" || (!input.metadata_only && source.kind === "message");
      if (!validKind || source.label !== "Mail" ||
        !/^mail:(?:[1-9]|[1-5][0-9]|60)$/.test(source.source_ref) || source.page != null) return null;
    } else {
      if (source.kind !== (input.metadata_only ? "metadata" : "document") || source.label !== "Document" ||
        !/^document:[a-f0-9]{32}$/.test(source.source_ref) ||
        (source.page != null && (typeof source.page !== "number" || !Number.isInteger(source.page) || source.page < 1 || source.page > 100))) return null;
      pages.push(typeof source.page === "number" ? source.page : null);
    }
    refs.push(source.source_ref);
  }
  if (new Set(refs).size !== refs.length || (input.status !== "ok" && refs.length)) return null;
  return {
    type: CONNECTOR_READ_EXPERIENCE_TYPE, connector: input.connector as "mail" | "drive",
    status: input.status as ConnectorReadExperience["status"], sourceRefs: refs,
    truncated: input.truncated, metadataOnly: input.metadata_only,
    ...(reasons?.length ? { truncationReasons: reasons } : {}),
    ...(input.connector === "drive" ? { sourcePages: pages } : {}),
    ...(validBackgroundSearch ? { backgroundSearchAvailable: true,
      backgroundSearchQuery: backgroundQuery as string } : {}),
    ...(input.owner_compile_available === true && validOwnerQuery && validWindow
      ? { ownerCompileAvailable: true, ownerCompileQuery: ownerCompileQuery as string,
        ownerCompileWindow: validWindow } : {}),
  };
}
