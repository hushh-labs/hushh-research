import { describe, expect, it, vi } from "vitest";
import { ApiService } from "@/lib/services/api-service";
import {
  PrivateMailCustodyUpgradeRequiredError, privateGoogleStatus, notifyPrivateGoogleConnectorChanged,
  confirmPrivateGoogleAction, disconnectPrivateGoogleAccount, privateGoogleAccounts, privateMailAccounts,
} from "@/lib/services/private-google-connections";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn() } }));

const local = {
  accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
  provider: "google", status: "connected", isDefault: true, email: "primary@example.test",
  capabilities: { read: true, manage: true },
};
const hub = { ...local, custody: "hub", credentialId: null };
const legacy = "hub-calendar:default:0123456789abcdef";
const serve = (...accounts: unknown[]) => vi.mocked(ApiService.ownerPodRequest)
  .mockResolvedValueOnce(Response.json({ accounts }));

describe("owner Google account inventory", () => {
  it("reads both hosted Calendar generations without accepting a broker reference for deletion", async () => {
    serve({ ...local, credentialId: legacy });
    serve(hub);
    const first = await privateGoogleAccounts("calendar");
    expect(first).toMatchObject([hub]);
    expect(await privateGoogleAccounts("calendar")).toEqual(first);
    await expect(disconnectPrivateGoogleAccount("calendar", local.accountId, legacy)).rejects.toThrow("Unsupported");
    expect(ApiService.ownerPodRequest).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ ...hub, credentialId: local.credentialId }], [{ ...hub, isDefault: false }],
    [{ ...local, credentialId: null }], [{ ...local, credentialId: "hub-drive:1" }],
    [{ ...local, credentialId: "hub-calendar:default:reauth" }],
    [{ ...local, credentialId: legacy + ":extra" }],
    [hub, { ...local, accountId: "b".repeat(32), isDefault: false }],
  ])("rejects malformed or ambiguous inventory %#", async (...rows) => {
    serve(...rows);
    await expect(privateGoogleAccounts("calendar")).rejects.toThrow("Unsupported");
  });

  it("drops stale capabilities on reauth and never supplies hosted grants to local mailbox operations", async () => {
    serve({ ...local, credentialId: "hub-calendar:default:reauth", status: "needs_reauth" });
    expect(await privateGoogleAccounts("calendar")).toMatchObject([{
      custody: "hub", credentialId: null, capabilities: { read: false, manage: false },
    }]);
    serve(hub);
    const upgradeError = await privateMailAccounts().catch((err: unknown) => err);
    expect(upgradeError).toBeInstanceOf(PrivateMailCustodyUpgradeRequiredError);
    expect(upgradeError).toMatchObject({
      code: "MAIL_PRIVATE_CUSTODY_REQUIRED",
      email: "primary@example.test",
      message: "Reconnect Gmail to move your mailbox onto your private agent.",
    });
    expect((upgradeError as PrivateMailCustodyUpgradeRequiredError).accounts).toMatchObject([hub]);
    serve(local);
    expect(await privateMailAccounts()).toMatchObject([local]);
  });

  it.each([true, false])("recovers only a current account list when a late save retires it (%s)", async (mounted) => {
    const request = vi.mocked(ApiService.ownerPodRequest);
    request.mockClear();
    let finish!: (response: Response) => void;
    request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    let current = true;
    const pending = privateGoogleAccounts("calendar", undefined, { isCurrent: () => current });
    const { invalidatePrivateGoogleConnectionCache } = await import("@/lib/services/private-google-connections");
    invalidatePrivateGoogleConnectionCache("calendar");
    current = mounted;
    if (mounted) serve(local);
    finish(Response.json({ accounts: [] }));
    if (mounted) await expect(pending).resolves.toMatchObject([local]);
    else await expect(pending).rejects.toThrow("account list changed");
    expect(request).toHaveBeenCalledTimes(mounted ? 2 : 1);
  });

  it.each(["absent", "connected", "needs_reauth", "new save", "new owner"] as const)(
    "retires only the pending verification for a confirmed disconnect (%s)", async scenario => {
      const { publishValidatedAuthSessionOwner } = await import("@/lib/auth/session-owner");
      const { recordGoogleReceipt, googleVerificationTarget, googleVerificationPending } =
        await import("@/lib/connections/google-access-receipt");
      const owner = "test-owner";
      const second = "b".repeat(32);
      const ok = { ok: true, status: "connected" } as const;
      const pending = { ...ok, legacyCleanup: "unconfirmed" } as const;
      publishValidatedAuthSessionOwner(owner);
      try {
        recordGoogleReceipt(owner, "gmail", { ...pending, accountId: local.accountId });
        recordGoogleReceipt(owner, "gmail", { ...pending, accountId: second });
        let finish!: (response: Response) => void;
        vi.mocked(ApiService.ownerPodRequest).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        const deletion = disconnectPrivateGoogleAccount("gmail", local.accountId, local.credentialId);
        if (scenario === "new owner") publishValidatedAuthSessionOwner("different-owner");
        if (scenario === "new save") recordGoogleReceipt(owner, "gmail", { ...pending, accountId: local.accountId });
        const status = scenario.startsWith("new ") ? "absent" : scenario;
        finish(Response.json({ accountId: local.accountId, providerRevoked: null, status }));
        await deletion;
        expect(googleVerificationPending(owner, "gmail")).toBe(true);
        recordGoogleReceipt(owner, "gmail", { ...ok, accountId: second });
        expect(googleVerificationTarget(owner, "gmail")).toBe(scenario === "absent" ? undefined : local.accountId);
        expect(googleVerificationPending(owner, "gmail")).toBe(scenario !== "absent");
      } finally {
        recordGoogleReceipt(owner, "gmail", { ...ok, accountId: local.accountId });
        recordGoogleReceipt(owner, "gmail", { ...ok, accountId: second });
        publishValidatedAuthSessionOwner(null);
      }
    },
  );

  it("keeps a revoked Calendar grant out of both caches when earlier reads settle last", async () => {
    const request = vi.mocked(ApiService.ownerPodRequest);
    let finishAccounts!: (response: Response) => void;
    let finishStatus!: (response: Response) => void;
    request.mockReturnValueOnce(new Promise<Response>(resolve => { finishAccounts = resolve; }));
    request.mockReturnValueOnce(new Promise<Response>(resolve => { finishStatus = resolve; }));
    const accounts = privateGoogleAccounts("calendar");
    const status = privateGoogleStatus("calendar");

    notifyPrivateGoogleConnectorChanged("calendar");
    serve();
    request.mockResolvedValueOnce(Response.json({ connectorId: "calendar", status: "absent" }));
    await expect(privateGoogleAccounts("calendar")).resolves.toEqual([]);
    await expect(privateGoogleStatus("calendar")).resolves.toMatchObject({ status: "absent" });

    finishAccounts(Response.json({ accounts: [local] }));
    finishStatus(Response.json({ ...local, connectorId: "calendar" }));
    await Promise.all([accounts, status]);
    const cached = { cacheTtlMs: 15_000 };
    await expect(privateGoogleAccounts("calendar", undefined, cached)).resolves.toEqual([]);
    await expect(privateGoogleStatus("calendar", undefined, cached)).resolves.toMatchObject({
      status: "absent", capabilities: { read: false, manage: false },
    });
  });

  it("uses plain human-readable error copy without internal jargon when Calendar confirm fails", async () => {
    const proposalId = "gcal_ValidProposalId12345678";
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: { code: "CALENDAR_ACTION_REFUSED" } }), { status: 502 }),
    );
    await expect(confirmPrivateGoogleAction(proposalId, "calendar", 1)).rejects.toThrow(
      "Could not save this Google Calendar change right now. Check Google Calendar before trying again.",
    );

    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(
      Response.json({ proposalId, kind: "calendar", result: null }),
    );
    const outcomeErr = await confirmPrivateGoogleAction(proposalId, "calendar", 1).catch((e) => e as Error);
    expect(outcomeErr.message).not.toMatch(/private agent|Check the provider/i);
    expect(outcomeErr.message).toContain("Google Calendar");

    await expect(confirmPrivateGoogleAction("bad_id", "calendar", 1)).rejects.toThrow(
      "This confirmation is no longer valid. Ask One to prepare it again.",
    );

    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(
      Response.json({
        proposalId,
        kind: "calendar",
        result: { status: "confirmed", alreadyConfirmed: true, event: { id: "evt_1" } },
      }),
    );
    await expect(confirmPrivateGoogleAction(proposalId, "calendar", 1)).resolves.toMatchObject({
      status: "confirmed",
      alreadyConfirmed: true,
      event: { id: "evt_1" },
    });

    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: { code: "calendar_availability_changed" } }), { status: 409 }),
    );
    await expect(confirmPrivateGoogleAction(proposalId, "calendar", 1)).rejects.toMatchObject({
      name: "GoogleCalendarError",
      status: 409,
      reasonCode: "calendar_availability_changed",
      calendarRefusal: true,
      message: "That time became busy, so nothing was added. Ask One for newly available times.",
    });
  });
});
