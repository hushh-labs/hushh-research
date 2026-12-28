// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const { saveMergedDomain, loadDomainData, loadDomainSnapshot } = vi.hoisted(() => ({
  saveMergedDomain: vi.fn(),
  loadDomainData: vi.fn(),
  loadDomainSnapshot: vi.fn(),
}));

vi.mock("@/lib/services/consent-export-refresh-orchestrator", () => ({ConsentExportRefreshOrchestrator:{ensureRunning:vi.fn(async()=>{})}}));
vi.mock("@/lib/services/pkm-write-coordinator", () => ({ PkmWriteCoordinator: { saveMergedDomain } }));
vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  PersonalKnowledgeModelService: { loadDomainData, loadDomainSnapshot },
}));

import { planSecretCaptures } from "@/lib/pkm/secret-span-guard";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import { prepareCredentialShare, buildSecretItemExport } from "@/lib/services/credential-sharing-service";
import { SecretsLockedError, SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import { credentialUseExpiry, sealTransientCredentialUse } from "@/lib/pkm/website-credential-lease";
import { parseWebsiteCredentialItem } from "@/lib/pkm/website-credential";
import { canonicalJson } from "@/lib/services/owner-pod-crypto";
import { base64AnyDecode, base64UrlEncode } from "@/lib/one/ai-selection-seal";
import { KycIdentityDocumentsService } from "@/lib/services/kyc-identity-documents-service";
import { decryptData, encryptData, type EncryptedPayload } from "@/lib/vault/encrypt";

/**
 * The reserved `secrets` domain: a value is stored only as vault-key
 * ciphertext, the plaintext beside it (summary and manifest) holds neither the
 * value nor its label, and nothing is decrypted without an unlocked vault.
 */

const VAULT_KEY = "0f".repeat(32);
const API_KEY = ["s", "k-proj-", "fakefake0000fakefake9f2a"].join("");
const CONTEXT = { userId: "user_1", vaultKey: VAULT_KEY, vaultOwnerToken: "owner_token" };

type Sent = {
  ciphertext: EncryptedPayload;
  summary: unknown;
  manifest: unknown;
  mergeDecision: unknown;
  confirmation: unknown;
};
let stored: EncryptedPayload | null = null;
let testVaultKey = VAULT_KEY;
const sent: Sent[] = [];

beforeEach(() => {
  testVaultKey = VAULT_KEY;
  stored = null;
  sent.length = 0;
  saveMergedDomain.mockReset().mockImplementation(async (params) => {
    await params.beforeEffect?.();
    const currentDomainData = stored ? JSON.parse(await decryptData(stored, testVaultKey)) : {};
    const plan = await params.build({ currentDomainData, currentManifest: null, attempt: 0 });
    // Mirror PersonalKnowledgeModelService.applyMergeDecisionToDomain: without
    // replace_domain, plain object merge would resurrect deleted item keys.
    const nextDomainData =
      plan.mergeDecision?.merge_mode === "replace_domain"
        ? plan.domainData
        : {
            ...currentDomainData,
            ...plan.domainData,
            items: {
              ...(currentDomainData.items ?? {}),
              ...(plan.domainData.items ?? {}),
            },
          };
    stored = await encryptData(JSON.stringify(nextDomainData), testVaultKey);
    sent.push({
      ciphertext: stored,
      summary: plan.summary,
      manifest: plan.manifest,
      mergeDecision: plan.mergeDecision,
      confirmation: params.confirmation,
    });
    return { success: true, saveState: "saved", fullBlob: {}, dataVersion: sent.length };
  });
  loadDomainData.mockReset().mockImplementation(async () =>
    stored ? JSON.parse(await decryptData(stored, testVaultKey)) : null);
  loadDomainSnapshot.mockReset().mockImplementation(async () => ({
    snapshot: stored ? { contentRevision: Math.max(1, sent.length), manifestRevision: Math.max(1, sent.length) } : null,
    data: stored ? JSON.parse(await decryptData(stored, testVaultKey)) : null,
  }));
});

describe("SecretsVaultService", () => {
  it("preserves read failures and carries owner guards to the existing removal and identity writers", async () => {
    loadDomainSnapshot.mockRejectedValueOnce(new Error("read_unavailable"));
    await expect(SecretsVaultService.listSecrets(CONTEXT)).rejects.toThrow("read_unavailable");
    const beforeEffect = vi.fn().mockRejectedValue(new Error("retired"));
    await expect(SecretsVaultService.removeSecret({ ...CONTEXT, secretId: "sec_00000000000000a1", beforeEffect })).rejects.toThrow("retired");
    await expect(KycIdentityDocumentsService.fileDocument({ ...CONTEXT, documentType: "passport", number: "SYNTHETIC_NUMBER", label: "Synthetic", beforeEffect })).rejects.toThrow("retired");
    expect(beforeEffect).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(0);
    const input = { ...CONTEXT, documentType: "passport" as const, number: "SYNTHETIC_NUMBER", label: "First synthetic document", sourceSecretId: "sec_00000000000000a1" };
    await KycIdentityDocumentsService.fileDocument(input);
    await KycIdentityDocumentsService.fileDocument({ ...input, label: "Repeated offer must not overwrite", number: "DIFFERENT_SYNTHETIC_NUMBER" });
    const domain = JSON.parse(await decryptData(stored!, VAULT_KEY));
    expect(Object.keys(domain.identity_documents)).toEqual(["doc_00000000000000a1"]);
    expect(domain.identity_documents.doc_00000000000000a1).toMatchObject({ number: "SYNTHETIC_NUMBER", label: input.label });
  });
  it("round-trips a value as ciphertext, with no value or label in the plaintext envelope", async () => {
    const plan = planSecretCaptures([`openai key ${API_KEY}`]);
    const saved = await SecretsVaultService.saveCaptures({ ...CONTEXT, captures: plan.captures, surface: "chat" });
    expect(saved.ok).toBe(true);

    const [write] = sent;
    expect(write!.confirmation).toEqual({ confirmedByUser: true, surface: "chat", source: "secrets_vault" });
    expect(JSON.stringify(write!.ciphertext)).not.toContain(API_KEY);
    const envelope = JSON.stringify([write!.summary, write!.manifest]);
    expect(envelope).not.toContain(API_KEY);
    expect(envelope).not.toContain("openai API key");
    expect(write!.summary).toMatchObject({ domain_intent: "secrets", item_count: 1, storage_mode: "encrypted_domain" });
    expect(Object.values(write!.summary as Record<string, unknown>).every((value) => typeof value !== "object")).toBe(true);

    const [item] = await SecretsVaultService.listSecrets(CONTEXT);
    expect(item).toMatchObject({ label: "openai API key ending 9f2a", kind: "credential", fileTo: "none" });
    expect(JSON.stringify(item)).not.toContain(API_KEY);
    await expect(SecretsVaultService.revealSecret({ ...CONTEXT, secretId: item!.id })).resolves.toBe(API_KEY);
  });

  it("reuses the stored item when the same value is sent again", async () => {
    const first = planSecretCaptures([`key ${API_KEY}`]);
    await SecretsVaultService.saveCaptures({ ...CONTEXT, captures: first.captures, surface: "chat" });
    const second = planSecretCaptures([`again ${API_KEY}`]);
    const saved = await SecretsVaultService.saveCaptures({ ...CONTEXT, captures: second.captures, surface: "chat" });
    expect(saved.ok && saved.resolved.get(second.captures[0]!.id)?.id).toBe(first.captures[0]!.id);
    expect(await SecretsVaultService.listSecrets(CONTEXT)).toHaveLength(1);
  });

  it("reveals nothing without an unlocked vault (negative control)", async () => {
    const plan = planSecretCaptures([`key ${API_KEY}`]);
    await SecretsVaultService.saveCaptures({ ...CONTEXT, captures: plan.captures, surface: "chat" });
    loadDomainSnapshot.mockClear();

    await expect(
      SecretsVaultService.revealSecret({ ...CONTEXT, vaultKey: null, secretId: plan.captures[0]!.id }),
    ).rejects.toBeInstanceOf(SecretsLockedError);
    expect(loadDomainSnapshot).not.toHaveBeenCalled();
    await expect(SecretsVaultService.revealSecret({ ...CONTEXT, secretId: plan.captures[0]!.id })).resolves.toBe(API_KEY);
  });

  it("saves nothing, and says so, while the vault is locked", async () => {
    const plan = planSecretCaptures([`key ${API_KEY}`]);
    const saved = await SecretsVaultService.saveCaptures({ ...CONTEXT, vaultKey: null, captures: plan.captures, surface: "chat" });
    expect(saved).toMatchObject({ ok: false, reason: "locked" });
    expect(saveMergedDomain).not.toHaveBeenCalled();
  });
});


describe("canonical Secrets website logins", () => {
  const input = { label: "Synthetic account", boundOrigins: ["https://example.com"], username: "synthetic-owner",
    password: "SYNTHETIC_WEBSITE_PASSWORD_123", totpSecret: "JBSWY3DPEHPK3PXP", notes: "Private note", staySignedInEnabled: false };
  const guarded = { ...CONTEXT, beforeEffect: vi.fn(async () => {}) };
  it("reads Search Console records in place and preserves flat secrets and unknown fields on edit/removal", async () => {
    const id = "sec_aaaaaaaaaaaaaaaa";
    const generic = { label: "Synthetic key", kind: "credential", pattern_id: "api_key", value: API_KEY, extra: { preserved: true } };
    const website = { label: input.label, kind: "credential", pattern_id: "website_credential", value: input.password,
      created_at: "2026-11-26", updated_at: "2026-11-26", unknown: { retained: true },
      credential: { title: input.label, origin: input.boundOrigins[0], domain: "example.com", url: "https://example.com/login?owner=synthetic", username: input.username, extra: "retained" } };
    stored = await encryptData(JSON.stringify({ items: { [id]: website, sec_bbbbbbbbbbbbbbbb: generic } }), VAULT_KEY);
    const [first] = await SecretsVaultService.listWebsiteLogins(guarded);
    expect(first).toMatchObject({ id, revision: 1, staySignedInEnabled: false });
    expect(JSON.stringify(first)).not.toContain(input.password);
    await SecretsVaultService.saveWebsiteLogin(guarded, { ...input, notes: "Changed", staySignedInEnabled: true }, first);
    const updated = JSON.parse(await decryptData(stored!, VAULT_KEY));
    expect(updated.items.sec_bbbbbbbbbbbbbbbb).toEqual(generic);
    expect(updated.items[id]).toMatchObject({ unknown: { retained: true }, revision: 2, credential: { extra: "retained", url: website.credential.url }, stay_signed_in_enabled: true });
    expect(JSON.stringify(sent[0]!.summary)).not.toContain(input.label);
    expect(JSON.stringify(sent[0]!.ciphertext)).not.toContain(input.password);
    const [latest] = await SecretsVaultService.listWebsiteLogins(guarded);
    await expect(SecretsVaultService.saveWebsiteLogin(guarded, input, first)).rejects.toMatchObject({ code: "WEBSITE_REVISION_STALE" });
    await SecretsVaultService.removeWebsiteLogin(guarded, latest!);
    expect(JSON.parse(await decryptData(stored!, VAULT_KEY)).items).toEqual({ sec_bbbbbbbbbbbbbbbb: generic });
    // Unsupported records remain in Secrets; v1 flags are never silently reinterpreted.
    expect(parseWebsiteCredentialItem(id, { ...website, schema_version: 1, stay_signed_in_enabled: "true" })).toBeNull();
    expect(parseWebsiteCredentialItem(id, { ...website, credential: { ...website.credential, origin: "https://example.com:8443" }, bound_origins: ["https://example.com:8443"] })).not.toBeNull();
  });
  it("uses authoritative encrypted reads for cross-device edit, deletion and failed reconciliation", async () => {
    await SecretsVaultService.saveWebsiteLogin(guarded, input);
    const [first] = await SecretsVaultService.listWebsiteLogins(guarded);
    const staleCiphertext = stored!;
    const stale = JSON.parse(await decryptData(staleCiphertext, VAULT_KEY));
    loadDomainData.mockResolvedValue(stale);
    const authoritativeRead = loadDomainSnapshot.getMockImplementation()!;
    loadDomainSnapshot.mockImplementation(async params => params.force ? authoritativeRead(params) : { data: JSON.parse(await decryptData(staleCiphertext, VAULT_KEY)), snapshot: { contentRevision: 1, manifestRevision: 1 } });
    const changed = structuredClone(stale); changed.items[first!.id].value = "CHANGED_SYNTHETIC_PASSWORD"; changed.items[first!.id].revision += 1;
    stored = await encryptData(JSON.stringify(changed), VAULT_KEY);
    expect((await SecretsVaultService.readWebsiteLogin(guarded, first!.id)).password).toBe("CHANGED_SYNTHETIC_PASSWORD");
    expect(loadDomainSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({ domain: "secrets", force: true }));
    loadDomainSnapshot.mockRejectedValueOnce(new Error("authority_unavailable"));
    await expect(SecretsVaultService.listWebsiteLogins(guarded)).rejects.toThrow("authority_unavailable");
    stored = await encryptData(JSON.stringify({ items: {} }), VAULT_KEY);
    await expect(SecretsVaultService.readWebsiteLogin(guarded, first!.id)).rejects.toMatchObject({ code: "WEBSITE_LOGIN_UNAVAILABLE" });
    expect(loadDomainData).not.toHaveBeenCalled();
  });
  it("seals only to the task ephemeral key after fresh source/owner checks with no durable password wrap", async () => {
    await SecretsVaultService.saveWebsiteLogin(guarded, input);
    const [summary] = await SecretsVaultService.listWebsiteLogins(guarded);
    const pair = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]) as CryptoKeyPair;
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const now = Math.floor(Date.now() / 1000);
    const request = { operationId: "operation_123", taskId: "browser_" + "a".repeat(32), podId: "pod", incarnation: "incarnation", controlEpoch: 1,
      origin: input.boundOrigins[0]!, recordRevision: summary!.revision, sourceContentRevision: 1, sourceManifestRevision: 1, rememberSession: false,
      taskExpiresAt: now + 10, leaseKey: { id: "lease_" + "a".repeat(32), publicKey: base64UrlEncode(publicKey), expiresAt: now + 60 } };
    const { envelope } = await sealTransientCredentialUse(guarded, summary!.id, request);
    expect(envelope.aad.expiresAt).toBe(now + 10);
    expect(envelope.aad).not.toHaveProperty("podKeyId");
    const epk = base64AnyDecode(envelope.epk);
    const ephemeral = await crypto.subtle.importKey("raw", epk, { name: "X25519" }, false, []);
    const shared = await crypto.subtle.deriveBits({ name: "X25519", public: ephemeral }, pair.privateKey, 256);
    const salt = new Uint8Array(64); salt.set(epk); salt.set(publicKey, 32);
    const material = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
    const raw = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode("hussh/website-credential-use/v1") }, material, 256);
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
    const decoded = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64AnyDecode(envelope.iv), additionalData: new TextEncoder().encode(canonicalJson(envelope.aad)) }, key, base64AnyDecode(envelope.ct));
    expect(JSON.parse(new TextDecoder().decode(decoded))).toEqual({ username: input.username, password: input.password, totpSecret: input.totpSecret });
    expect(JSON.stringify(envelope)).not.toContain(input.password);
    await expect(sealTransientCredentialUse(guarded, summary!.id, { ...request, sourceContentRevision: 2 })).rejects.toMatchObject({ code: "WEBSITE_LEASE_REFUSED" });
    await expect(sealTransientCredentialUse(guarded, summary!.id, { ...request, taskExpiresAt: now })).rejects.toMatchObject({ code: "WEBSITE_LEASE_EXPIRED" });
    let current = true;
    const pending = sealTransientCredentialUse({ ...guarded, beforeEffect: async () => { if (!current) throw new Error("retired"); } }, summary!.id, request);
    current = false;
    await expect(pending).rejects.toThrow("retired");
    const data = JSON.parse(await decryptData(stored!, VAULT_KEY));
    expect(data.items[summary!.id]).not.toHaveProperty("podWrap");
    expect(credentialUseExpiry(now + 100, now + 20)).toBe(now + 20);
  });
  it.each([
    ["empty username", "", "synthetic-password"],
    ["oversized password", "synthetic-owner", "p".repeat(5000)],
    ["UTF-8 byte overflow", "synthetic-owner", "😀".repeat(1025)],
    ["encoded payload overflow", "synthetic-owner", "\u0001".repeat(3000)],
  ])("preserves %s in encrypted Secrets while refusing a Browser lease", async (_reason, username, password) => {
    await SecretsVaultService.saveWebsiteLogin(guarded, { ...input, username, password });
    const [summary] = await SecretsVaultService.listWebsiteLogins(guarded);
    const ciphertext = stored!;
    const now = Math.floor(Date.now() / 1000);
    await expect(sealTransientCredentialUse(guarded, summary!.id, {
      operationId: "operation_123", taskId: "browser_" + "a".repeat(32), podId: "pod", incarnation: "incarnation", controlEpoch: 1,
      origin: input.boundOrigins[0]!, recordRevision: summary!.revision, sourceContentRevision: 1, sourceManifestRevision: 1, rememberSession: false,
      taskExpiresAt: now + 60, leaseKey: { id: "lease_" + "a".repeat(32), publicKey: base64UrlEncode(new Uint8Array(32)), expiresAt: now + 60 },
    })).rejects.toMatchObject({ code: "WEBSITE_BROWSER_MANUAL_REQUIRED" });
    expect(stored).toEqual(ciphertext);
    expect(await SecretsVaultService.readWebsiteLogin(guarded, summary!.id)).toMatchObject({ username, password });
    expect(await SecretsVaultService.listWebsiteLogins(guarded)).toEqual([summary]);
  });
  it("prepares only an owner-selected Secrets item for a registered recipient and refreshes generic item grants without siblings", async () => {
    await SecretsVaultService.saveWebsiteLogin(guarded, input);
    const [item] = await SecretsVaultService.listWebsiteLogins(guarded);
    const data = JSON.parse(await decryptData(stored!, VAULT_KEY));
    data.items.sec_bbbbbbbbbbbbbbbb = { label: "Synthetic API key", kind: "credential", pattern_id: "api_key", value: API_KEY };
    stored = await encryptData(JSON.stringify(data), VAULT_KEY);
    const browser = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
    publishValidatedAuthSessionOwner(CONTEXT.userId);
    const api = vi.spyOn(ApiService, "apiFetch").mockResolvedValue(Response.json({ request_id: "request_123", scope: `attr.secrets.items.${item!.id}`,
      scope_handle: "s_selected_secret", recipient_key_fingerprint: "synthetic-fingerprint", duration_hours: 24,
      recipient: { app_id: "registered_app", agent_id: "agent", key_id: "key", public_key: "synthetic-public-key", fingerprint: "synthetic-fingerprint", label: "Selected app" } }));
    try {
      const review = await prepareCredentialShare({ ...CONTEXT, beforeEffect: guarded.beforeEffect }, { credentialId: item!.id, appId: "registered_app", branch: "items", durationHours: 24 });
      expect(review.scope).toBe(`attr.secrets.items.${item!.id}`);
      const body = JSON.parse(String(api.mock.calls[0]![1]!.body));
      expect(body).toMatchObject({ secret_id: item!.id, branch: "items", recipient_kind: "registered_app", recipient_app_id: "registered_app" });
      expect(body).not.toHaveProperty("pod_id");
      const exported = await buildSecretItemExport({ ...CONTEXT, scope: "attr.secrets.items.sec_bbbbbbbbbbbbbbbb" });
      expect(exported.payload.secrets.items).toEqual({ sec_bbbbbbbbbbbbbbbb: data.items.sec_bbbbbbbbbbbbbbbb });
      expect(JSON.stringify(exported.payload)).not.toContain(input.password);
      await expect(buildSecretItemExport({ ...CONTEXT, scope: "attr.secrets.items" })).rejects.toMatchObject({ code: "CREDENTIAL_GRANT_INVALID" });
    } finally { api.mockRestore(); publishValidatedAuthSessionOwner(null); if (browser) Object.defineProperty(globalThis, "window", browser); else Reflect.deleteProperty(globalThis, "window"); }
  });
  it("imports old owner-wrapped logins only on explicit unlocked recovery and leaves legacy ciphertext intact", async () => {
    const vector = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "..", "consent-protocol/tests/fixtures/website_credential_vector_v1.json"), "utf8"));
    const old = { summary: { [vector.record.aad.credentialId]: { id: vector.record.aad.credentialId, label: "Legacy synthetic account", boundOrigins: vector.record.aad.boundOrigins, revision: vector.record.aad.revision } },
      secrets: { [vector.record.aad.credentialId]: vector.record }, tombstones: {} };
    const legacyBytes = JSON.stringify(old);
    const read = loadDomainSnapshot.getMockImplementation()!;
    loadDomainSnapshot.mockImplementation(async params => params.domain === "credentials" ? { data: old, snapshot: { contentRevision: 1, manifestRevision: 1 } } : read(params));
    const context = { ...guarded, userId: vector.record.aad.ownerId, vaultKey: vector.ownerVaultKeyHex };
    testVaultKey = vector.ownerVaultKeyHex;
    await expect(SecretsVaultService.importLegacyWebsiteLogins({ ...context, vaultKey: null })).rejects.toBeInstanceOf(SecretsLockedError);
    expect(await SecretsVaultService.importLegacyWebsiteLogins(context)).toBe(1);
    const once = JSON.parse(await decryptData(stored!, testVaultKey));
    expect(Object.values(once.items)).toHaveLength(1);
    expect(Object.values(once.items)[0]).toMatchObject({ value: vector.expectedPayload.password, legacy_source: { domain: "credentials", id: vector.record.aad.credentialId } });
    expect(await SecretsVaultService.importLegacyWebsiteLogins(context)).toBe(1);
    expect(Object.keys(JSON.parse(await decryptData(stored!, testVaultKey)).items)).toEqual(Object.keys(once.items));
    expect(JSON.stringify(old)).toBe(legacyBytes);
  });

  it("triggers fail-safe cascade wipe of Core Postgres secret shares when removing a website login", async () => {
    const { InformationExchangeService } = await import("@/lib/services/information-exchange-service");
    const wipeSpy = vi
      .spyOn(InformationExchangeService, "cascadeWipeSecrets")
      .mockResolvedValue({ wiped_count: 1, share_ids: ["shs_1"], reason: "secrets_vault_remove" });
    try {
      await SecretsVaultService.saveWebsiteLogin(guarded, input);
      const [saved] = await SecretsVaultService.listWebsiteLogins(guarded);
      expect(await SecretsVaultService.removeWebsiteLogin(guarded, saved!)).toBe(true);
      expect(wipeSpy).toHaveBeenCalledWith(
        { secret_id: saved!.id, reason: "secrets_vault_remove" },
        CONTEXT.vaultOwnerToken,
      );
    } finally {
      wipeSpy.mockRestore();
    }
  });

  it("parses 1Password, Chrome, Bitwarden, and Apple Passwords CSV exports locally and seals in one commit", async () => {
    const { parseWebsiteLoginCsv } = await import("@/lib/pkm/website-login-csv-import");

    // 1. Chrome CSV export
    const chromeCsv = [
      "name,url,username,password,note",
      'Heroku Login,https://the-internet.herokuapp.com/login,tomsmith,"Super,Secret""Pass!","Test note"',
      "Insecure HTTP,http://insecure.example.com/login,bob,pass123,",
    ].join("\r\n");
    const chromeParsed = parseWebsiteLoginCsv(chromeCsv);
    expect(chromeParsed.inputs).toHaveLength(1);
    expect(chromeParsed.skippedNonHttps).toBe(1);
    expect(chromeParsed.inputs[0]).toMatchObject({
      label: "Heroku Login",
      boundOrigins: ["https://the-internet.herokuapp.com"],
      username: "tomsmith",
      password: 'Super,Secret"Pass!',
      notes: "Test note",
    });

    // 2. 1Password CSV export with archived skip
    const onePasswordCsv = [
      "Title,Url,Username,Password,OTPAuth,Archived",
      "GitHub,https://github.com/login,octocat,SYNTHETIC_GH_PASS,otpauth://totp/GitHub?secret=JBSWY3DPEHPK3PXP,false",
      "Old Portal,https://old.example.com,legacy,SYNTHETIC_OLD_PASS,,true",
    ].join("\n");
    const onePassParsed = parseWebsiteLoginCsv(onePasswordCsv);
    expect(onePassParsed.inputs).toHaveLength(1);
    expect(onePassParsed.skippedArchived).toBe(1);
    expect(onePassParsed.inputs[0]).not.toHaveProperty("totpSecret");

    // 3. Bitwarden + Apple Passwords headers
    const bitwardenCsv = [
      "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp",
      ",0,login,Portal,Note,,0,https://portal.example.com/app,alice@example.com,SYNTHETIC_BW_PASS,",
      ",0,note,Secure Note,Body,,,,,,",
    ].join("\n");
    const bwParsed = parseWebsiteLoginCsv(bitwardenCsv);
    expect(bwParsed.inputs).toHaveLength(1);
    expect(bwParsed.inputs[0]?.boundOrigins).toEqual(["https://portal.example.com"]);

    const appleCsv = [
      "Title,URL,Username,Password,Notes,OTPAuth",
      "Apple Cloud,https://icloud.com,kushal@example.com,SYNTHETIC_APPLE_PASS,,",
    ].join("\n");
    const appleParsed = parseWebsiteLoginCsv(appleCsv);
    expect(appleParsed.inputs).toHaveLength(1);

    // Seal batch into Secrets in a single writeItems commit and verify idempotent update.
    sent.length = 0;
    const firstImport = await SecretsVaultService.importCsvWebsiteLogins(guarded, [
      ...chromeParsed.inputs,
      ...onePassParsed.inputs,
      ...bwParsed.inputs,
      ...appleParsed.inputs,
    ]);
    expect(firstImport).toEqual({ created: 4, updated: 0 });
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]!.ciphertext)).not.toContain("SYNTHETIC_GH_PASS");

    const secondImport = await SecretsVaultService.importCsvWebsiteLogins(guarded, [
      { ...onePassParsed.inputs[0]!, password: "SYNTHETIC_GH_ROTATED_PASS" },
    ]);
    expect(secondImport).toEqual({ created: 0, updated: 1 });
    const allLogins = await SecretsVaultService.listWebsiteLogins(guarded);
    expect(allLogins).toHaveLength(4);
    const ghSummary = allLogins.find((row) => row.boundOrigins.includes("https://github.com"));
    expect((await SecretsVaultService.readWebsiteLogin(guarded, ghSummary!.id)).password).toBe(
      "SYNTHETIC_GH_ROTATED_PASS",
    );

    // Removing a website login must pass replace_domain so deleted item keys are not resurrected.
    expect(await SecretsVaultService.removeWebsiteLogin(guarded, ghSummary!)).toBe(true);
    expect(sent.at(-1)?.mergeDecision).toEqual({ merge_mode: "replace_domain" });
    const remainingLogins = await SecretsVaultService.listWebsiteLogins(guarded);
    expect(remainingLogins).toHaveLength(3);
    expect(remainingLogins.some((row) => row.id === ghSummary!.id)).toBe(false);
  });
});

it("encrypts passkey metadata and prevents changing its access policy", async () => {
  const record = { rpDomain: "example.org", username: "test-owner", authenticator: "Personal tablet" };
  const draft = { label: "Passkey", kind: "passkey" as const, value: JSON.stringify(record), notes: "See recovery folder" };
  const { id } = await SecretsVaultService.saveManualSecret(CONTEXT, draft);
  const governance = { agentAccess: "blind_broker_only" as const, shareable: true, boundAdapter: "browser_login" as const };
  await SecretsVaultService.saveManualSecret(CONTEXT, { ...draft, id, governance });
  expect(await SecretsVaultService.listSecrets(CONTEXT)).toMatchObject([{
    id, kind: "passkey", notes: draft.notes, governance: { agentAccess: "never", shareable: false, boundAdapter: "none" },
  }]);
  expect(await SecretsVaultService.revealSecret({ ...CONTEXT, secretId: id })).toBe(draft.value);
  for (const value of [...Object.values(record), draft.notes]) expect(JSON.stringify(sent)).not.toContain(value);
  await expect(SecretsVaultService.saveManualSecret(CONTEXT, {
    ...draft, value: JSON.stringify({ ...record, privateKey: "unexpected" }),
  })).rejects.toThrow();
  expect(sent).toHaveLength(2);
});
