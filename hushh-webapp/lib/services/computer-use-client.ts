import { Capacitor } from "@capacitor/core";
import { ApiService, type ApiFetchOptions } from "./api-service";
import { AuthService } from "./auth-service";
import {
  isValidatedAuthSessionOwnerCurrent,
  matchesValidatedFirebaseIdentity,
  snapshotValidatedAuthSessionOwner,
  snapshotValidatedAuthSessionPrincipal,
} from "@/lib/auth/session-owner";
import {
  createDirectComputerUseTransport,
  parseComputerUseSnapshot,
  readComputerUseJson,
} from "@/lib/computer-use/direct-transport";
import type {
  ComputerUseBinding,
  ComputerUseEnvironment,
  ComputerUsePhase,
  ComputerUseSnapshot,
  ComputerUseTransport,
} from "@/lib/computer-use/contracts";

type Admission = { ownerId: string; podId: string; environment: string };

export type BrowserSignInForgetReceipt = Readonly<{
  fenced: boolean;
  persisted: boolean;
  deletion_requested: boolean;
  physical_deletion: "subject_to_cloud_retention";
  remote_logout: false;
}>;

/** Owner-selected cleanup does not discover, bind or initialize a Browser task. */
export async function forgetBrowserSignIn(input: {
  ownerId: string; secId: string; origins: readonly string[]; signal: AbortSignal; isCurrent: () => boolean;
}): Promise<BrowserSignInForgetReceipt> {
  const owner = snapshotValidatedAuthSessionOwner();
  const current = () => !input.signal.aborted && input.isCurrent() && owner?.userId === input.ownerId && isValidatedAuthSessionOwnerCurrent(owner);
  const check = () => { if (!current()) throw new Error("BROWSER_OWNER_CHANGED"); };
  check();
  const origins = [...input.origins];
  if (!/^sec_[a-f0-9]{16}$/.test(input.secId) || origins.length < 1 || origins.length > 16 ||
    new Set(origins).size !== origins.length || origins.some(origin => {
      try { const url = new URL(origin); return origin.length > 2048 || url.protocol !== "https:" || url.origin !== origin; }
      catch { return true; }
    })) throw new Error("BROWSER_SESSION_FORGET_REFUSED");
  return boundedOwnerRequest(input.signal, async signal => {
    const requestCurrent = () => current() && !signal.aborted;
    const checkRequest = () => { if (!requestCurrent()) throw new Error("BROWSER_OWNER_CHANGED"); };
    const admission = await ApiService.getComputerUseAdmission(signal);
    checkRequest();
    if (!admission || admission.ownerId !== input.ownerId || !admission.podId) throw new Error("BROWSER_OWNER_UNAVAILABLE");
    const response = await ApiService.ownerPodRequest("browser/sessions/forget", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal,
      body: JSON.stringify({ sec_id: input.secId, origins }),
    }, false, undefined, admission.podId, requestCurrent);
    checkRequest();
    const value = await readComputerUseJson(response);
    checkRequest();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("BROWSER_SESSION_FORGET_UNCONFIRMED");
    const receipt = value as Record<string, unknown>;
    if (Object.keys(receipt).length !== 5 || typeof receipt.fenced !== "boolean" || typeof receipt.persisted !== "boolean" ||
      typeof receipt.deletion_requested !== "boolean" || receipt.physical_deletion !== "subject_to_cloud_retention" || receipt.remote_logout !== false) {
      throw new Error("BROWSER_SESSION_FORGET_UNCONFIRMED");
    }
    return receipt as BrowserSignInForgetReceipt;
  });
}

function expectedWireEnvironment(admissionEnv: string): ComputerUseEnvironment | null {
  if (admissionEnv === "dev" || admissionEnv === "development") return "development";
  if (admissionEnv === "uat") return "uat";
  return null;
}
export type ComputerUseCapability = {
  available: boolean;
  code: string;
  publicResearchOnly?: boolean;
};
export type DiscoveredBrowserTask = {
  binding: ComputerUseBinding;
  phase: ComputerUsePhase;
  current: boolean;
  conversationId?: string | null;
  /** Finished in a conversation; One has not reported its result yet. */
  findingsPending?: boolean;
};

async function boundedOwnerRequest<T>(
  signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const request = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interrupted: (() => void) | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      interrupted = () => {
        request.abort();
        reject(new Error("BROWSER_REQUEST_CANCELLED"));
      };
      signal.addEventListener("abort", interrupted, { once: true });
      timer = setTimeout(() => {
        request.abort();
        reject(new Error("BROWSER_REQUEST_TIMEOUT"));
      }, 45_000);
      if (signal.aborted) interrupted();
    });
    return await Promise.race([run(request.signal), deadline]);
  } finally {
    clearTimeout(timer);
    if (interrupted) signal.removeEventListener("abort", interrupted);
  }
}

/** Identity and credentials remain with the existing admitted owner-pod transport. */
export class ComputerUseClient {
  private admission: Admission | null = null;
  private available = false;
  private incarnation: string | null = null;

  private readonly receipts = new Map<string, string>();
  private readonly ownerSession = snapshotValidatedAuthSessionOwner();
  private readonly principal = snapshotValidatedAuthSessionPrincipal();
  private readonly initialJsFirebaseUid = AuthService.getCurrentUser()?.uid || undefined;

  constructor(
    private readonly ownerId: string,
    private readonly getVaultOwnerToken: () => string | null = () => null,
  ) {}

  private isCurrent = (): boolean => {
    const platform = Capacitor.getPlatform?.();
    const isNative = platform === "ios" || platform === "android";
    const current = this.ownerSession?.userId === this.ownerId
      && isValidatedAuthSessionOwnerCurrent(this.ownerSession)
      && matchesValidatedFirebaseIdentity(
        this.principal?.firebaseUid ?? this.ownerId,
        AuthService.getCurrentUser()?.uid || undefined,
        { isNative, initialJsFirebaseUid: this.initialJsFirebaseUid },
      );
    if (!current) this.receipts.clear();
    return current;
  };

  private request = async (
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const admission = this.admission;
    if (
      !admission ||
      !this.isCurrent() ||
      admission.ownerId !== this.ownerId ||
      !path.startsWith("/api/one/pod/browser/")
    )
      throw new Error("BROWSER_OWNER_UNAVAILABLE");
    const isSseStream = path.endsWith("/events");
    const isBinaryFrame = path.endsWith("/frame");
    const requestOptions: ApiFetchOptions = isBinaryFrame
      ? { ...init, responseType: "arraybuffer" }
      : init;
    const response = await ApiService.ownerPodRequest(
      path.slice("/api/one/pod/".length),
      requestOptions,
      isSseStream,
      undefined,
      admission.podId,
      this.isCurrent,
    );
    if (!this.isCurrent())
      throw new Error("BROWSER_OWNER_CHANGED");
    return response;
  };

  async capability(signal: AbortSignal): Promise<ComputerUseCapability> {
    return boundedOwnerRequest(signal, (request) =>
      this.readCapability(request),
    );
  }

  async tasks(signal: AbortSignal): Promise<DiscoveredBrowserTask[]> {
    return boundedOwnerRequest(signal, async (request) => {
      await this.readCapability(request);
      const wireEnv = this.admission ? expectedWireEnvironment(this.admission.environment) : null;
      if (!this.admission || !wireEnv) return [];
      const response = await this.request("/api/one/pod/browser/tasks", {
        signal: request,
        cache: "no-store",
      });
      if (!response.ok) throw new Error("BROWSER_TASK_DISCOVERY_UNAVAILABLE");
      const body = await readComputerUseJson(response);
      if (request.aborted || !Array.isArray(body) || body.length > 20)
        throw new Error("BROWSER_TASK_RESPONSE_REFUSED");
      return body.map((item) => {
        const source = item?.binding;
        const phase = item?.phase as ComputerUsePhase;
        if (
          source?.owner_id !== this.ownerId ||
          source?.pod_id !== this.admission?.podId ||
          source?.environment !== wireEnv ||
          typeof source.incarnation !== "string" ||
          !source.incarnation ||
          source.incarnation.length > 256 ||
          typeof source.task_id !== "string" ||
          !/^browser_[a-f0-9]{32}$/.test(source.task_id) ||
          ![
            "running",
            "needs_owner",
            "completed",
            "unavailable",
            "outcome_uncertain",
            "cancelled",
          ].includes(phase)
        ) {
          throw new Error("BROWSER_TASK_RESPONSE_REFUSED");
        }
        const current = source.incarnation === this.incarnation;
        if (
          !current &&
          ![
            "completed",
            "cancelled",
            "unavailable",
            "outcome_uncertain",
          ].includes(phase)
        ) {
          throw new Error("BROWSER_TASK_RESPONSE_REFUSED");
        }
        return {
          binding: {
            ownerId: this.ownerId,
            podId: source.pod_id,
            incarnation: source.incarnation,
            taskId: source.task_id,
            environment: wireEnv,
          },
          phase,
          current,
          ...(typeof item?.conversation_id === "string" && item.conversation_id
            ? { conversationId: item.conversation_id }
            : {}),
          ...(item?.findings_pending === true && current ? { findingsPending: true } : {}),
        };
      });
    });
  }

  private async readCapability(
    signal: AbortSignal,
  ): Promise<ComputerUseCapability> {
    if (!this.isCurrent()) throw new Error("BROWSER_OWNER_UNAVAILABLE");
    this.available = false;
    this.incarnation = null;
    const admission = await ApiService.getComputerUseAdmission(signal);
    if (signal.aborted || !this.isCurrent()) throw new Error("BROWSER_REQUEST_CANCELLED");
    this.admission = admission;
    const wireEnv = admission ? expectedWireEnvironment(admission.environment) : null;
    if (!admission || !wireEnv) {
      this.admission = null;
      return { available: false, code: "BROWSER_CLOUD_GATE_UNAVAILABLE" };
    }
    const response = await this.request("/api/one/pod/browser/capability", {
      signal,
      cache: "no-store",
    });
    if (!response.ok) throw new Error("BROWSER_CAPABILITY_UNAVAILABLE");
    const body = (await readComputerUseJson(response)) as {
      available?: unknown;
      code?: unknown;
      public_research_only?: unknown;
      owner_id?: unknown;
      pod_id?: unknown;
      incarnation?: unknown;
      environment?: unknown;
    };
    if (signal.aborted) throw new Error("BROWSER_REQUEST_CANCELLED");
    if (body.owner_id !== undefined || body.available === true) {
      if (
        body.owner_id !== this.ownerId ||
        body.pod_id !== admission.podId ||
        body.environment !== wireEnv ||
        typeof body.incarnation !== "string" ||
        !body.incarnation ||
        body.incarnation.length > 256
      ) {
        throw new Error("BROWSER_CAPABILITY_REFUSED");
      }
      this.incarnation = body.incarnation;
    }
    this.available = body.available === true;
    return {
      available: this.available,
      code:
        typeof body.code === "string"
          ? body.code
          : "BROWSER_CLOUD_GATE_UNAVAILABLE",
      publicResearchOnly: body.public_research_only === true,
    };
  }

  async start(
    input: {
      requestId: string;
      goal: string;
      allowedOrigins: string[];
      startPaused?: boolean;
      conversationId?: string;
    },
    signal: AbortSignal,
  ): Promise<ComputerUseSnapshot> {
    return boundedOwnerRequest(signal, (request) =>
      this.startTask(input, request),
    );
  }

  private async startTask(
    input: {
      requestId: string;
      goal: string;
      allowedOrigins: string[];
      startPaused?: boolean;
      conversationId?: string;
    },
    signal: AbortSignal,
  ): Promise<ComputerUseSnapshot> {
    if (!this.available || !this.admission || !this.incarnation)
      throw new Error("BROWSER_CLOUD_GATE_UNAVAILABLE");
    const admission = this.admission;
    const expectedIncarnation = this.incarnation;
    const safeConversationId =
      typeof input.conversationId === "string" &&
      /^[a-zA-Z0-9_.:-]{1,256}$/.test(input.conversationId)
        ? input.conversationId
        : undefined;
    const response = await this.request("/api/one/pod/browser/tasks", {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        "X-Browser-Pod-Incarnation": expectedIncarnation,
      },
      body: JSON.stringify({
        request_id: input.requestId,
        goal: input.goal,
        allowed_origins: input.allowedOrigins,
        fields: [],
        ...(input.startPaused ? { start_paused: true } : {}),
        ...(safeConversationId ? { conversation_id: safeConversationId } : {}),
      }),
    });
    if (!response.ok) throw new Error("BROWSER_TASK_UNAVAILABLE");
    const body = (await readComputerUseJson(response)) as {
      binding?: { incarnation?: unknown; task_id?: unknown };
    };
    if (signal.aborted) throw new Error("BROWSER_REQUEST_CANCELLED");
    const incarnation = body.binding?.incarnation;
    const taskId = body.binding?.task_id;
    if (
      incarnation !== expectedIncarnation ||
      typeof taskId !== "string" ||
      !taskId
    ) {
      throw new Error("BROWSER_TASK_RESPONSE_REFUSED");
    }
    const wireEnv = expectedWireEnvironment(admission.environment);
    if (!wireEnv) {
      throw new Error("BROWSER_CLOUD_GATE_UNAVAILABLE");
    }
    const binding: ComputerUseBinding = {
      ownerId: this.ownerId,
      podId: admission.podId,
      incarnation,
      taskId,
      environment: wireEnv,
    };
    return parseComputerUseSnapshot(body, binding);
  }

  transport(): ComputerUseTransport {
    return createDirectComputerUseTransport(
      this.request,
      (binding, reviewId, signal) =>
        boundedOwnerRequest(signal, (request) =>
          this.confirmReview(binding, reviewId, request),
        ),
      async (binding, signal) => {
        if (
          signal.aborted ||
          !this.isCurrent() ||
          binding.ownerId !== this.ownerId ||
          binding.podId !== this.admission?.podId
        ) {
          return null;
        }
        if (typeof ApiService.resolveOwnerPodBrowserStreamSession !== "function") {
          return null;
        }
        return ApiService.resolveOwnerPodBrowserStreamSession(
          binding.podId,
          () => this.isCurrent() && !signal.aborted,
        );
      },
    );
  }

  private async confirmReview(binding: ComputerUseBinding, reviewId: string, signal: AbortSignal): Promise<string> {
    if (binding.ownerId !== this.ownerId || binding.podId !== this.admission?.podId
      || binding.incarnation !== this.incarnation || !/^dir_[a-f0-9]{32}$/.test(reviewId)) {
      throw new Error("BROWSER_REVIEW_CHANGED");
    }
    const token = this.getVaultOwnerToken();
    if (!token || !this.isCurrent()) throw new Error("BROWSER_OWNER_UNAVAILABLE");
    const response = await this.request(`/api/one/pod/browser/tasks/${encodeURIComponent(binding.taskId)}`, {
      signal, cache: "no-store", headers: { "X-Browser-Pod-Incarnation": binding.incarnation },
    });
    const body = await readComputerUseJson(response) as { review?: { review_id?: unknown; purpose?: unknown; coordination?: unknown } };
    const snapshot = parseComputerUseSnapshot(body, binding);
    if (snapshot.review?.id !== reviewId || body.review?.review_id !== reviewId) throw new Error("BROWSER_REVIEW_CHANGED");
    const review = browserCoordination(body.review.coordination, binding, body.review.purpose);
    // Retain only the receipt in memory so a lost pod response can validate the
    // same consumption. Never send another owner confirmation automatically.
    if (signal.aborted || this.getVaultOwnerToken() !== token || !this.isCurrent()) {
      throw new Error("BROWSER_OWNER_CHANGED");
    }
    const cached = this.receipts.get(reviewId);
    if (cached) return cached;
    if (this.receipts.size >= 256) throw new Error("BROWSER_REVIEW_LIMIT");
    const confirmed = await ApiService.apiFetch("/api/one/pod/browser-approval/confirm", {
      method: "POST", signal, cache: "no-store",
      isEffectCurrent: () => this.isCurrent() && this.getVaultOwnerToken() === token && !signal.aborted,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ review, directive_id: reviewId, confirmed: true }),
    });
    const result = await readComputerUseJson(confirmed) as { status?: unknown; directive_id?: unknown; receipt?: unknown };
    if (signal.aborted || this.getVaultOwnerToken() !== token || !this.isCurrent()
      || result.status !== "confirmed" || result.directive_id !== reviewId
      || typeof result.receipt !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(result.receipt)) {
      throw new Error("BROWSER_CONFIRMATION_UNVERIFIED");
    }
    this.receipts.set(reviewId, result.receipt);
    return result.receipt;
  }
}

/** Project metadata explicitly: a compromised response cannot upload private terms to the hub. */
function browserCoordination(value: unknown, binding: ComputerUseBinding, purpose: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("BROWSER_REVIEW_CHANGED");
  const source = value as Record<string, unknown>;
  const selected = source.binding as Record<string, unknown> | undefined;
  const allowedSourceEnvs = binding.environment === "uat" ? ["uat"] : ["dev", "development"];
  if (!selected || typeof selected !== "object" || Array.isArray(selected)
    || selected.owner_id !== binding.ownerId || selected.pod_id !== binding.podId
    || selected.task_id !== binding.taskId || selected.incarnation !== binding.incarnation
    || selected.environment !== binding.environment || !Number.isSafeInteger(selected.expires_at)
    || (selected.expires_at as number) <= Date.now() / 1000
    || source.purpose !== purpose || !["model_process", "disclose", "session_remember", "session_restore", "provider_safety", "credential_fill"].includes(String(purpose))
    || typeof source.commitment !== "string" || !/^[a-f0-9]{64}$/.test(source.commitment)
    || !allowedSourceEnvs.includes(String(source.environment))
    || typeof source.pod_key_id !== "string" || !source.pod_key_id || source.pod_key_id.length > 128
    || typeof source.service_uid !== "string" || !source.service_uid || source.service_uid.length > 256
    || !Number.isSafeInteger(source.epoch) || (source.epoch as number) < 1) {
    throw new Error("BROWSER_REVIEW_CHANGED");
  }
  return {
    binding: { owner_id: binding.ownerId, pod_id: binding.podId, task_id: binding.taskId,
      incarnation: binding.incarnation, environment: binding.environment, expires_at: selected.expires_at },
    purpose, commitment: source.commitment, pod_key_id: source.pod_key_id,
    environment: source.environment, epoch: source.epoch, service_uid: source.service_uid,
  };
}
