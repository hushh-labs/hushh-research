// @vitest-environment jsdom
import { inspect } from "node:util";
import { webcrypto } from "node:crypto";
import { Activity, createElement as h, createRef, useImperativeHandle, useState } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VaultLockGuard } from "@/components/vault/vault-lock-guard";
import { peekAgentChatConversationMessages, upsertAgentChatHistoryConversation } from "@/lib/agent/agent-chat-history-cache";
import { rememberInAppChat, selectedInAppChat } from "@/lib/agent/in-app-chat-selection";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { resolveGeminiRuntimeConnection } from "@/lib/connections/gemini-runtime-configuration";
import { ApiService } from "@/lib/services/api-service";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { deriveKeyFromPassphrase } from "@/lib/vault/passphrase-key";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useVault, VaultProvider } from "@/lib/vault/vault-context";

// Exercise the production lock, guard, credential resolution and caches. Keep
// authentication, remote orchestration and the OS unlock surface offline.
const auth = vi.hoisted(() => ({
  userId: "audit-owner", user: { uid: "audit-owner", getIdToken: async () => null },
  loading: false, sessionVerificationRequired: false,
}));
vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => auth }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("@/lib/agent/agent-chat-history-cache", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/agent/agent-chat-history-cache")>(),
  // Disable background pagination only. Reads, writes and eviction use the real store.
  warmAgentChatHistoryCache: async () => null,
}));
vi.mock("@/lib/navigation/agent-navigation", () => ({ navigateToAgentChat: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@/lib/progress/step-progress-context", () => {
  const steps = { beginTask: vi.fn(), completeTaskStep: vi.fn(), endTask: vi.fn() };
  return { useStepProgress: () => steps };
});
vi.mock("@/lib/auth/use-session-chrome-suppression", () => ({ useSessionChromeSuppression: vi.fn() }));
vi.mock("@/components/auth/session-privacy-gate", () => ({ SessionPrivacyGate: () => null }));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({ VaultUnlockDialog: () => null }));
vi.mock("@/components/app-ui/hushh-loader", () => ({ HushhLoader: () => null }));
vi.mock("@/lib/services/vault-service", () => ({
  VaultAuthSessionNotReadyError: class extends Error {},
  VaultService: {
    checkVault: async () => true, peekVaultPresence: () => true,
    refreshVaultPresence: async () => true, invalidateVaultStateCache: vi.fn(),
  },
}));
vi.mock("@/lib/capacitor", () => ({
  HushhConsent: { clearIMessageSession: async () => null, publishIMessageSession: vi.fn() },
}));
vi.mock("@/lib/observability/growth", () => ({ trackGrowthFunnelStepCompleted: vi.fn() }));
vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getIdToken: async () => null, getCurrentUser: () => auth.user },
}));
vi.mock("@/lib/services/pkm-upgrade-orchestrator", () => ({
  PkmUpgradeOrchestrator: { ensureRunning: async () => {}, pauseForLocalAuthResume: async () => {} },
}));
vi.mock("@/lib/services/consent-export-refresh-orchestrator", () => ({
  ConsentExportRefreshOrchestrator: { ensureRunning: async () => {}, pauseForLocalAuthResume: vi.fn() },
}));
vi.mock("@/lib/services/unlock-warm-orchestrator", () => ({
  UnlockWarmOrchestrator: { queueLocationRecipientKeyBootstrap: vi.fn(), run: async () => {} },
}));

afterEach(() => {
  cleanup();
  useOneConversationSession.getState().clearSession();
  CacheService.getInstance().invalidateUser(auth.userId);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Fixed non-production canaries. Only the kind and channel appear on a detection.
const secret = {
  key: "a1b2c3d4".repeat(8), token: "owner-session-canary",
  pkm: "decrypted-profile-canary", chat: "conversation-canary", draft: "draft-canary",
  byok: "synthetic-model-key-canary", connector: "synthetic-connector-canary",
  phrase: "offline-audit-phrase-canary",
};

function mountVault() {
  const vault = createRef<ReturnType<typeof useVault>>();
  function Probe() {
    const current = useVault();
    useImperativeHandle(vault, () => current, [current]);
    return null;
  }
  let initial = secret.chat;
  function PrivatePane() {
    const [text] = useState(initial);
    return h("article", null, text);
  }
  function tree(mode: "visible" | "hidden") {
    const guard = h(VaultLockGuard, { children: h(PrivatePane) });
    return h(VaultProvider, { children: [h(Probe, { key: "probe" }), h(Activity, { key: "tab", mode }, guard)] });
  }
  const view = render(tree("visible"));
  async function unlock() {
    await act(async () => {
      expect(vault.current!.unlockVault(secret.key, secret.token, Date.now() + 3_600_000)).toBe(true);
    });
    expect(vault.current!.ownerTokenStatus).toBe("valid");
  }
  return {
    current: () => vault.current!, unlock,
    lock: async () => { await act(async () => vault.current!.lockVault()); },
    mode: (mode: "visible" | "hidden") => view.rerender(tree(mode)),
    changeInitial: (text: string) => { initial = text; },
    text: () => view.container.textContent,
  };
}

it("treats lock as an unmount boundary even for a paused Activity", async () => {
  const app = mountVault();
  await app.unlock();
  expect(app.text()).toContain(secret.chat);
  app.mode("hidden");
  expect(app.text()).toContain(secret.chat);
  const previous = app.current();
  const epoch = snapshotVaultSessionEpoch();
  await app.lock();
  expect(isVaultSessionEpochCurrent(epoch)).toBe(false);
  expect(previous.getVaultKey()).toBeNull();
  expect(previous.getVaultOwnerToken()).toBeNull();
  expect(app.current()).toMatchObject({ vaultKey: null, vaultOwnerToken: null, ownerTokenStatus: "locked" });
  await waitFor(() => expect(app.text()).not.toContain(secret.chat));
  app.changeInitial("fresh tab");
  await app.unlock();
  app.mode("visible");
  expect(app.text()).toContain("fresh tab");
  expect(app.text()).not.toContain(secret.chat);
});

function storedText() {
  return [localStorage, sessionStorage].flatMap(store =>
    Array.from({ length: store.length }, (_, i) => {
      const key = store.key(i)!;
      return [key, store.getItem(key)];
    }));
}

function observableGlobals() {
  // Inspect direct strings and app data properties without invoking browser getters.
  return Object.entries(Object.getOwnPropertyDescriptors(window))
    .filter(([name, descriptor]) => typeof descriptor.value === "string" || /hushh|hussh|vault|pkm|byok|connector/i.test(name))
    .map(([name, descriptor]) => [name, descriptor.value]);
}

function checkCanaries(channel: string, data: unknown) {
  const text = inspect(data, { customInspect: false, depth: 10, maxArrayLength: null, maxStringLength: null });
  for (const [kind, marker] of Object.entries(secret)) {
    expect(text.includes(marker), `${channel} retained a ${kind} marker`).toBe(false);
  }
}

const credentials = { userId: auth.userId, vaultKey: secret.key, vaultOwnerToken: secret.token };

it("drops the chat and decrypted PKM working sets without writing plaintext to Web Storage or console", async () => {
  const writes = vi.spyOn(Storage.prototype, "setItem");
  // A write removed before lock must still be observable to the audit.
  const probe = "synthetic-storage-control";
  for (const store of [localStorage, sessionStorage]) {
    store.setItem(probe, "control");
    store.removeItem(probe);
  }
  expect(writes.mock.calls.filter(([key]) => key === probe)).toHaveLength(2);
  const logs = (["debug", "info", "log", "warn", "error"] as const).map(level =>
    vi.spyOn(console, level).mockImplementation(() => {}));
  vi.stubGlobal("crypto", webcrypto);
  const app = mountVault();
  const userId = auth.userId;
  const cache = CacheService.getInstance();
  const blob = CACHE_KEYS.PKM_DECRYPTED_BLOB(userId);
  const session = useOneConversationSession.getState;
  const source = vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue({
    llm: { credential_mode: "byok", gemini_api_key: secret.byok },
    connector: { token: secret.connector },
  });
  const key = await deriveKeyFromPassphrase(secret.phrase, new Uint8Array(16));
  expect(key.algorithm.name).toBe("AES-GCM");
  await app.unlock();
  expect(app.current().getVaultKey()).toBe(secret.key);
  expect(app.current().getVaultOwnerToken()).toBe(secret.token);
  expect(await PersonalKnowledgeModelService.loadRuntimeSecret({
    ...credentials, credentialRef: "pkm:runtime_secrets.connector.token",
  })).toBe(secret.connector);
  expect((await resolveGeminiRuntimeConnection(credentials)).credential).toBe(secret.byok);
  source.mockResolvedValue(null);
  expect((await resolveGeminiRuntimeConnection(credentials)).credential).toBe(secret.byok);
  cache.set(blob, { note: secret.pkm });
  expect(cache.get(blob)).toEqual({ note: secret.pkm });
  upsertAgentChatHistoryConversation({
    userId, conversationId: "chat",
    messages: [{ id: "m", conversation_id: "chat", role: "user", content: secret.chat, status: "complete" }],
  });
  expect(peekAgentChatConversationMessages(userId, "chat")?.[0].content).toBe(secret.chat);
  for (const id of ["first", "second"]) {
    session().ensureComposerDraft(userId, id);
    session().updateComposerDraft(userId, session().composerDraft!.context, draft => ({ ...draft, input: secret.draft }));
  }
  expect(session().parkedDrafts[0]?.input).toBe(secret.draft);
  expect(session().composerDraft?.input).toBe(secret.draft);
  checkCanaries("unlocked storage", storedText());
  await app.lock();
  expect(cache.peek(blob)).toBeNull();
  expect(peekAgentChatConversationMessages(userId, "chat")).toBeNull();
  expect(session().composerDraft).toBeNull();
  expect(session().parkedDrafts).toEqual([]);
  checkCanaries("locked storage", storedText());
  checkCanaries("window", observableGlobals());
  await app.unlock();
  expect((await resolveGeminiRuntimeConnection(credentials)).credential).toBeNull();
  await app.lock();
  checkCanaries("transient writes", writes.mock.calls);
  checkCanaries("console", logs.flatMap(log => log.mock.calls));
});

it("discards BYOK reads started before lock even after the same owner reopens the vault", async () => {
  const app = mountVault();
  await app.unlock();
  let finish!: (value: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  vi.spyOn(PersonalKnowledgeModelService, "loadRuntimeSecret")
    .mockResolvedValue(null).mockResolvedValueOnce("byok").mockImplementationOnce(() => {
      started();
      return pending;
    });
  const old = resolveGeminiRuntimeConnection(credentials);
  await reading;
  await app.lock();
  await app.unlock();
  finish(secret.byok);
  expect((await old).credential).toBeNull();
  expect((await resolveGeminiRuntimeConnection(credentials)).credential).toBeNull();
});


it("detects all marker kinds inside structured console fields", () => {
  for (const [kind, marker] of Object.entries(secret)) {
    expect(() => checkCanaries("control", [{ detail: marker }])).toThrow(`control retained a ${kind} marker`);
  }
});

function scopeToggleFixture() {
  const owner = "scope-audit-owner";
  const peer = "scope-audit-peer";
  const target = "attr.professional.work.*";
  const sibling = "attr.professional.projects.*";
  const peerOnly = "attr.professional.education.*";
  const pkm = PersonalKnowledgeModelService;
  const reads = { [owner]: 0, [peer]: 0 };
  let enabled = true;

  function catalog(userId: typeof owner | typeof peer) {
    const scopes = userId === peer ? [target, peerOnly] : enabled ? [target, sibling] : [sibling];
    return Response.json({
      user_id: userId, scopes,
      scope_entries: scopes.map(scope => ({ scope, wildcard: true })),
    });
  }

  // Only the HTTP boundary is simulated. Make the server change follow the actual write.
  const transport = vi.spyOn(ApiService, "apiFetch").mockImplementation(async (path, init) => {
    if (path === "/api/pkm/domains/professional/scope-exposure") {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        user_id: owner, expected_manifest_version: 4, revoke_matching_active_grants: true,
        changes: [{
          scope_handle: "professional.work", visibility_posture: "private", exposure_enabled: false,
        }],
      });
      enabled = false;
      return Response.json({
        success: true, manifest_version: 5, revoked_grant_count: 1,
        manifest: {
          user_id: owner, domain: "professional", manifest_version: 5,
          scope_registry: [{
            scope_handle: "professional.work", exposure_enabled: enabled, visibility_posture: "private",
            summary_projection: { top_level_scope_path: "work" },
          }],
        },
      });
    }
    for (const userId of [owner, peer] as const) {
      if (path !== `/api/pkm/scopes/${userId}`) continue;
      reads[userId]++;
      return catalog(userId);
    }
    throw new Error("Unexpected PKM audit request");
  });

  const read = (userId: string, force = false) => pkm.getAvailableScopes(userId, "fixture-only", { force });
  const disable = (mayPublish?: () => boolean) => pkm.updateScopeExposure({
    mayPublish,
    userId: owner, domain: "professional", expectedManifestVersion: 4, vaultOwnerToken: "fixture-only",
    changes: [{ scopeHandle: "professional.work", visibilityPosture: "private" }],
  });
  function dispose() {
    transport.mockRestore();
    for (const userId of [owner, peer]) CacheService.getInstance().invalidateUser(userId);
  }
  return { owner, peer, target, sibling, peerOnly, pkm, reads, catalog, transport, read, disable, dispose };
}

it("isolates cached owner catalogs and publishes the private manifest after a committed toggle", async () => {
  const f = scopeToggleFixture();
  try {
    expect((await f.read(f.owner)).allScopes).toEqual([f.target, f.sibling]);
    expect((await f.read(f.peer)).allScopes).toEqual([f.target, f.peerOnly]);
    expect((await f.read(f.owner)).allScopes).toEqual([f.target, f.sibling]);
    expect(f.reads).toEqual({ [f.owner]: 1, [f.peer]: 1 });

    expect(await f.disable()).toMatchObject({ success: true, manifestVersion: 5, revokedGrantCount: 1 });
    expect(await f.pkm.getDomainManifest(f.owner, "professional", "fixture-only")).toMatchObject({
      manifest_version: 5,
      scope_registry: [{ scope_handle: "professional.work", exposure_enabled: false }],
    });
    // This checks the committed source only. A forced refresh cannot certify
    // immediate invalidation of a warm catalog or a pending pre-toggle request.
    expect((await f.read(f.owner, true)).allScopes).toEqual([f.sibling]);
    expect(f.pkm.peekAvailableScopes(f.owner)?.scopeEntries).toEqual([{ scope: f.sibling, wildcard: true }]);
    expect((await f.read(f.peer)).allScopes).toEqual([f.target, f.peerOnly]);
    expect(f.reads).toEqual({ [f.owner]: 2, [f.peer]: 1 });
  } finally {
    f.dispose();
  }
});

// Immediate invalidation regressions
it("stops advertising a newly private scope immediately on peek and ordinary discovery", async () => {
  const f = scopeToggleFixture();
  try {
    expect((await f.read(f.owner)).allScopes).toContain(f.target);
    await f.disable();
    const peek = f.pkm.peekAvailableScopes(f.owner);
    const next = await f.read(f.owner);
    expect({
      peekStillOffersWork: peek?.allScopes.includes(f.target) ?? false,
      all: next.allScopes,
      wildcards: next.wildcardScopes,
      entries: next.scopeEntries?.map(entry => entry.scope),
      grouped: next.availableDomains.flatMap(domain => domain.scopes),
    }).toEqual({
      peekStillOffersWork: false,
      all: [f.sibling], wildcards: [f.sibling], entries: [f.sibling], grouped: [f.sibling],
    });
  } finally {
    f.dispose();
  }
});

it("does not let a pre-toggle discovery response replace the refreshed private catalog", async () => {
  const f = scopeToggleFixture();
  try {
    let release!: (response: Response) => void;
    const delayed = new Promise<Response>(resolve => { release = resolve; });
    const before = f.catalog(f.owner);
    f.transport.mockImplementationOnce(() => delayed);
    const oldRead = f.read(f.owner).catch(() => null);
    expect(f.transport).toHaveBeenCalledTimes(1);
    await f.disable();
    expect((await f.read(f.owner, true)).allScopes).toEqual([f.sibling]);
    release(before);
    await oldRead;
    expect((await f.read(f.owner)).allScopes).toEqual([f.sibling]);
  } finally {
    f.dispose();
  }
});

it("drops the conversation mirror when its owner locks", async () => {
  const app = mountVault();
  await app.unlock();
  const session = useOneConversationSession.getState;
  session().appendMirrorEvent({ source: "agent_chat", role: "user", text: secret.chat });
  expect(session().events.at(-1)?.text).toBe(secret.chat);
  await app.lock();
  expect(session().events).toEqual([]);
});

it("removes an unconsumed Mail handoff when its owner locks", async () => {
  const app = mountVault();
  await app.unlock();
  const { openMailComposeInChat } = await import("@/lib/mail/mail-compose-handoff");
  openMailComposeInChat({
    ownerId: auth.userId, accountKey: "account-a", expectedAccount: "account-a",
    accountEmail: "private-mailbox@example.invalid",
  });
  const session = useOneConversationSession.getState;
  expect(session().pendingHandoff?.mailCompose?.accountEmail).toBe("private-mailbox@example.invalid");
  await app.lock();
  expect(session().pendingHandoff).toBeNull();
});

it("evicts only the affected warm scope catalog on a consent event outside the exposure editor", async () => {
  const f = scopeToggleFixture();
  try {
    const owner = await f.read(f.owner);
    const peer = await f.read(f.peer);
    expect(owner.allScopes).toContain(f.target);
    expect(peer.allScopes).toEqual([f.target, f.peerOnly]);

    // Another client changes consent. This client receives only the mutation event.
    CacheSyncService.onConsentMutated(f.owner);
    expect(f.pkm.peekAvailableScopes(f.owner)).toBeNull();
    expect(f.pkm.peekAvailableScopes(f.peer)).toEqual(peer);
    f.transport.mockResolvedValueOnce(Response.json({
      user_id: f.owner, scopes: [f.sibling], scope_entries: [{ scope: f.sibling, wildcard: true }],
    }));
    const current = await f.read(f.owner);
    expect(current.allScopes).toEqual([f.sibling]);
    expect(f.pkm.peekAvailableScopes(f.owner)).toEqual(current);
    expect(await f.read(f.peer)).toEqual(peer);
    expect(f.transport).toHaveBeenCalledTimes(3);
  } finally {
    f.dispose();
  }
});

it("separates pending owner reads across consent changes while the peer keeps its original request", async () => {
  const f = scopeToggleFixture();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const server = f.transport.getMockImplementation()!;
    // Capture both original responses before the write, including their old visibility.
    const deferRead = async (...args: Parameters<typeof ApiService.apiFetch>) => {
      const response = await server(...args);
      await held;
      return response;
    };
    f.transport.mockImplementationOnce(deferRead).mockImplementationOnce(deferRead);
    const original = Promise.allSettled([f.read(f.owner)] as const);
    const firstPeer = f.read(f.peer);
    await f.disable();
    const current = f.read(f.owner);
    const coalesced = f.read(f.owner);
    const secondPeer = f.read(f.peer);

    // Never await a possibly stale shared promise before unblocking it.
    const started = { ...f.reads };
    release();
    const [[old], one, two, peer, joinedPeer] = await Promise.all([
      original, current, coalesced, firstPeer, secondPeer,
    ]);
    expect(started).toEqual({ [f.owner]: 2, [f.peer]: 1 });
    expect(one.allScopes).toEqual([f.sibling]);
    expect(two).toEqual(one);
    expect(old).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
    expect(f.pkm.peekAvailableScopes(f.owner)).toEqual(one);
    expect(peer.allScopes).toEqual([f.target, f.peerOnly]);
    expect(joinedPeer).toEqual(peer);
    expect(f.pkm.peekAvailableScopes(f.peer)).toEqual(peer);
    expect((await f.read(f.peer)).allScopes).toEqual([f.target, f.peerOnly]);
    expect(f.reads).toMatchObject({ [f.peer]: 1 });
  } finally {
    release();
    f.dispose();
  }
});

it("retires discovery after a late commit without publishing its manifest to a retired view", async () => {
  const f = scopeToggleFixture();
  try {
    expect((await f.read(f.owner)).allScopes).toContain(f.target);
    await f.disable(() => false);
    expect(f.pkm.peekAvailableScopes(f.owner)).toBeNull();
    expect(CacheService.getInstance().peek(CACHE_KEYS.DOMAIN_MANIFEST(f.owner, "professional"))).toBeNull();
    expect((await f.read(f.owner)).allScopes).toEqual([f.sibling]);
  } finally {
    f.dispose();
  }
});

it("keeps the committed discovery catalog when a toggle is rejected", async () => {
  const f = scopeToggleFixture();
  try {
    const original = await f.read(f.owner);
    f.transport.mockResolvedValueOnce(Response.json({}, { status: 409 }));
    await expect(f.disable()).rejects.toMatchObject({ status: 409 });
    expect(f.pkm.peekAvailableScopes(f.owner)).toEqual(original);
  } finally {
    f.dispose();
  }
});

async function seedPrivateChat() {
  const { openMailComposeInChat } = await import("@/lib/mail/mail-compose-handoff");
  openMailComposeInChat({
    ownerId: auth.userId, accountKey: "account-a", expectedAccount: "account-a",
    accountEmail: "private-mailbox@example.invalid",
  });
  const session = useOneConversationSession.getState;
  session().appendMirrorEvent({ source: "agent_chat", role: "user", text: secret.chat });
  expect(session().events).toHaveLength(1);
  expect(session().pendingHandoff?.mailCompose).toBeDefined();
  return session;
}

it.each([true, false])("drops queued private chat data on owner switch with unlocked=%s", async unlocked => {
  const app = mountVault();
  if (unlocked) await app.unlock();
  const session = await seedPrivateChat();
  const owner = auth.userId;
  try {
    auth.userId = auth.user.uid = "new-owner";
    app.mode("visible");
    expect(session()).toMatchObject({ events: [], pendingHandoff: null });
  } finally {
    auth.userId = auth.user.uid = owner;
  }
});

it("retains chat on same-key renewal and clears private payloads before lock returns", async () => {
  const app = mountVault();
  await app.unlock();
  const session = await seedPrivateChat();
  const { sessionId, pendingHandoff, events } = session();
  rememberInAppChat(auth.userId, "selected");
  await act(async () => {
    expect(app.current().unlockVault(secret.key, "renewed-token", Date.now() + 3_600_000)).toBe(true);
  });
  expect(session()).toMatchObject({ sessionId, pendingHandoff, events });
  act(() => {
    app.current().lockVault();
    expect(session()).toMatchObject({ sessionId, pendingHandoff: null, events: [] });
  });
  expect(selectedInAppChat(auth.userId)).toBe("selected");
});
