export type TransientCredentialUse = import("@/lib/pkm/website-credential-lease").WebsiteCredentialLease;
export type BrowserLoginSelection = import("@/lib/pkm/website-credential-lease").BrowserLoginSelection;
export type ComputerUseEnvironment = "development" | "uat";

/** Private, in-memory view of an admitted browser task. No hub transcript payloads. */
export type ComputerUseBinding = Readonly<{
  ownerId: string;
  podId: string;
  incarnation: string;
  taskId: string;
  environment: ComputerUseEnvironment;
}>;

export type ComputerUsePhase =
  | "unavailable" | "running" | "needs_owner"
  | "outcome_uncertain" | "completed" | "cancelled";

export type ComputerUsePauseReason =
  | "login_required"
  | "captcha_challenge"
  | "mfa_required"
  | "payment_confirmation"
  | "irreversible_action"
  | "owner_requested"
  | "review_required";

export type ComputerUseSiteSessionExport = Readonly<{
  siteDomain: string;
  cookieCount: number;
  originCount: number;
  approvedOrigins: readonly string[];
  remembered: boolean;
}>;

export type BrowserLoginCaptureOffer = Readonly<{
  canSaveLogin: true;
  origin: string;
  usernameHint: string;
  expiresAt: number;
}>;

export type ClaimedBrowserLogin = Readonly<{
  origin: string;
  username: string;
  password: string;
}>;

export type BrowserTabInfo = Readonly<{
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}>;

export type ComputerUseSnapshot = Readonly<{
  binding: ComputerUseBinding;
  phase: ComputerUsePhase;
  capability: "ready" | "unavailable";
  controlOwner: "agent" | "owner" | "stopped" | "uncertain";
  controlEpoch: number;
  nextSequence: number;
  revision: number;
  code?: string;
  pauseReason?: ComputerUsePauseReason;
  linkedRequestId?: string;
  inputPending?: boolean;
  goalCompleted?: boolean;
  savedLoginsAvailable?: boolean;
  credentialEntryActive?: boolean;
  activityReceipt?: import("@/lib/agent/compact-activity-receipt").CompactActivityReceipt;
  authorizationExpiresAt?: number;
  credentialRequest?: Readonly<{ operationId: string; handle: "owner_selection"; origin: string; leaseKey: import("@/lib/pkm/website-credential-lease").BrowserLoginLeaseKey }>;
  loginCapture?: BrowserLoginCaptureOffer;
  /** Owner-only task result; never insert into One's transcript or telemetry. */
  summary?: string;
  review?: ComputerUseReview;
  approvedOrigins?: readonly string[];
  rememberedSessionsAvailable?: boolean;
  publicResearchOnly?: boolean;
  viewport?: Readonly<{ width: number; height: number }>;
  tabs?: readonly BrowserTabInfo[];
  downloads?: readonly Readonly<{
    id: string;
    name: string;
    size: number;
    sha256: string;
    mimeType?: string;
    stagedFileId?: string;
  }>[];
}>;

export type ComputerUseReview = Readonly<{
  id: string;
  purpose: "model_process" | "disclose" | "session_remember" | "session_restore" | "provider_safety" | "credential_fill";
  model?: string;
  taskGoal?: string;
  resultStorage?: "owner_encrypted_log";
  origins: string[];
  destination?: string;
  details: Array<{ label: string; value: string }>;
}>;

export type BrowserCursorKind = "default" | "pointer" | "text" | "not-allowed" | "grab";

export type BrowserFocusedInput = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
  kind: "text" | "password" | "textarea" | "search";
}>;

export type BrowserInteractiveRegion = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
  cursor: "text" | "pointer" | "not-allowed" | "grab";
  inputKind?: "text" | "password" | "textarea" | "search" | null;
}>;

export type ComputerUseUiFeedback = Readonly<{
  cursor?: BrowserCursorKind;
  focusedInput?: BrowserFocusedInput | null;
  interactiveRegions?: readonly BrowserInteractiveRegion[];
}>;

export type ComputerUseFrame = Readonly<{
  binding: ComputerUseBinding;
  controlEpoch: number;
  sequence: number;
  screencastSeq?: number;
  mimeType?: "image/png" | "image/jpeg";
  width: number;
  height: number;
  png: Uint8Array;
  cursor?: BrowserCursorKind;
  focusedInput?: BrowserFocusedInput | null;
  interactiveRegions?: readonly BrowserInteractiveRegion[];
}>;

export type ManualBrowserInput =
  | { operation: "navigate"; url: string }
  | { operation: "back" }
  | { operation: "forward" }
  | { operation: "reload" }
  | { operation: "new_tab"; url?: string }
  | { operation: "switch_tab"; tab_id: string }
  | { operation: "close_tab"; tab_id: string }
  | { operation: "resize"; width: number; height: number }
  | { operation: "click"; x: number; y: number }
  | { operation: "drag"; x: number; y: number; destination_x: number; destination_y: number }
  | { operation: "type"; x: number; y: number; text: string; clear_before_typing: false; focus_existing?: true }
  | { operation: "keys"; keys: string[] }
  | { operation: "scroll"; direction: "up" | "down" | "left" | "right"; magnitude: number };

export type ComputerUseSessionOperation = "remember" | "restore" | "forget";
export type ComputerUseSessionReceipt =
  | { state: "review_required" | "remembered" | "restored" | "not_found" }
  | { state: "forgotten"; fenced: boolean; persisted: boolean; deletionRequested: boolean };

/** The adapter uses existing signed direct admission. This port never chooses an endpoint. */
export interface ComputerUseTransport {
  useTransientCredential?(binding: ComputerUseBinding, handle: string, operationId: string, epoch: number, payload: TransientCredentialUse, signal: AbortSignal): Promise<ComputerUseSnapshot>;
  prepareCredential?(binding: ComputerUseBinding, handle: string, operationId: string, epoch: number, selection: BrowserLoginSelection, signal: AbortSignal): Promise<ComputerUseSnapshot>;
  claimCapturedLogin?(binding: ComputerUseBinding, signal: AbortSignal): Promise<ClaimedBrowserLogin>;
  dismissCapturedLogin?(binding: ComputerUseBinding, signal: AbortSignal): Promise<ComputerUseSnapshot>;
  listTabs?(binding: ComputerUseBinding, signal: AbortSignal): Promise<readonly BrowserTabInfo[]>;
  releaseControl?(binding: ComputerUseBinding, controlEpoch: number, signal: AbortSignal): Promise<ComputerUseSnapshot>;
  exportSiteSession?(
    binding: ComputerUseBinding,
    siteDomain: string,
    signal: AbortSignal,
    options?: { remember?: boolean; origin?: string; accountId?: string },
  ): Promise<ComputerUseSiteSessionExport>;
  saveDownload?(binding: ComputerUseBinding, id: string, name: string, parent: string,
    signal: AbortSignal): Promise<{ fileId: string; bytes: number; sha256: string }>;
  read(binding: ComputerUseBinding, signal: AbortSignal): Promise<ComputerUseSnapshot>;
  control(
    binding: ComputerUseBinding,
    action: "takeover" | "halt" | "resume" | "cancel",
    controlEpoch: number,
    signal: AbortSignal,
  ): Promise<ComputerUseSnapshot>;
  input(
    binding: ComputerUseBinding,
    action: ManualBrowserInput & { sequence: number; control_epoch: number },
    signal: AbortSignal,
  ): Promise<ComputerUseSnapshot>;
  review(binding: ComputerUseBinding, reviewId: string, signal: AbortSignal): Promise<ComputerUseSnapshot>;
  session(binding: ComputerUseBinding, operation: ComputerUseSessionOperation, origin: string,
    accountId: string, signal: AbortSignal): Promise<ComputerUseSessionReceipt>;
  /** Server-pushed snapshot stream replacing background interval polling. */
  watchEvents?(
    binding: ComputerUseBinding,
    signal: AbortSignal,
    receive: (snapshot: ComputerUseSnapshot) => void,
  ): Promise<void>;
  /** Preview observations must not count as task activity or extend the idle lease. */
  watchFrames(
    binding: ComputerUseBinding,
    signal: AbortSignal,
    receive: (frame: ComputerUseFrame) => void,
    onUiFeedback?: (feedback: ComputerUseUiFeedback) => void,
  ): Promise<void>;
  /** Non-mutating hover cursor probe over an active preview stream when supported. */
  sendHover?(binding: ComputerUseBinding, x: number, y: number): void;
}

export function sameComputerUseBinding(a: ComputerUseBinding, b: ComputerUseBinding): boolean {
  return a.ownerId === b.ownerId && a.podId === b.podId && a.incarnation === b.incarnation
    && a.taskId === b.taskId && a.environment === b.environment;
}

export function isComputerUseTerminal(phase: ComputerUsePhase): boolean {
  return ["unavailable", "completed", "cancelled", "outcome_uncertain"].includes(phase);
}

export function manualBrowserInputAllowed(snapshot: ComputerUseSnapshot | null): boolean {
  return Boolean(snapshot?.capability === "ready" && snapshot.controlOwner === "owner"
    && !snapshot.review && !snapshot.credentialEntryActive && !isComputerUseTerminal(snapshot.phase));
}

export function isComputerUseActivelyStreaming(snapshot: ComputerUseSnapshot | null): boolean {
  if (!snapshot || snapshot.credentialEntryActive || snapshot.capability !== "ready" || isComputerUseTerminal(snapshot.phase)) {
    return false;
  }
  return (
    snapshot.phase === "running" ||
    snapshot.controlOwner === "owner" ||
    snapshot.code === "BROWSER_AGENT_STANDBY"
  );
}
