import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  privateGoogleAccounts: vi.fn(),
}));

vi.mock("@/lib/services/private-google-connections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/private-google-connections")>();
  return {
    ...actual,
    privateGoogleAccounts: mocks.privateGoogleAccounts,
  };
});

import { A2uiConnectorSurfaceCard } from "@/components/a2ui/a2ui-connector-surface-card";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { notifyCalendarConnectionChanged } from "@/lib/calendar/use-calendar-connection-status";
import {
  applyA2uiMessage,
  ONE_A2UI_CATALOG,
  type A2uiComponent,
  type A2uiSurfaces,
} from "@/lib/a2ui/surface-store";
import { PRIVATE_GOOGLE_CONNECTOR_CHANGED, notifyPrivateGoogleConnectorChanged } from "@/lib/services/private-google-connections";

function buildConnectorSurface({
  provider = "gmail",
  status = "connected",
  title = "Gmail",
  rows = [["kushal@hushh.ai", "Primary"]],
  actions = [
    { label: "Add another account", intent: `connector.add_account:${provider}`, variant: "primary" as const },
    { label: "Manage", intent: `connector.open_hub:${provider}`, variant: "outline" as const },
  ],
}: {
  provider?: string;
  status?: string;
  title?: string;
  rows?: string[][];
  actions?: Array<{
    label: string;
    intent: string;
    variant?: "primary" | "outline" | "secondary";
  }>;
} = {}) {
  const surfaces = [
    {
      version: "1.0",
      createSurface: {
        catalogId: ONE_A2UI_CATALOG,
        surfaceId: `connector-${provider}`,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title,
            subtitle: "Gmail is connected in this Sandbox.",
            capabilityAccent: "mail",
            children: rows.length > 0 ? ["accounts", "actions"] : ["actions"],
          },
          ...(rows.length > 0
            ? [
                {
                  id: "accounts",
                  component: "DataTable",
                  label: "Connected accounts",
                  columns: ["Account", "Status"],
                  rows,
                },
              ]
            : []),
          {
            id: "actions",
            component: "ActionRow",
            actions,
          },
        ],
        dataModel: {
          surfaceKind: "connector_status",
          provider,
          status,
        },
      },
    },
  ].reduce<A2uiSurfaces>((acc, msg) => applyA2uiMessage(acc, msg), new Map());

  const surface = surfaces.get(`connector-${provider}`)!;
  const root = surface.components.get("root") as Extract<A2uiComponent, { component: "SurfaceCard" }>;
  return { surface, root };
}

describe("A2uiConnectorSurfaceCard", () => {
  beforeEach(() => {
    mocks.privateGoogleAccounts.mockReset();
  });

  it("renders visible official brand SVG icon, connected account row, multi-account CTA, and zero sandbox jargon", async () => {
    mocks.privateGoogleAccounts.mockResolvedValue([
      {
        accountId: "acct-1",
        email: "kushal@hushh.ai",
        displayName: "Kushal Trivedi",
        isDefault: true,
        status: "connected",
        grantedScopes: [],
        capabilities: { read: true, manage: true },
        updatedAt: null,
      },
    ]);

    const onTrigger = vi.fn();
    const { surface, root } = buildConnectorSurface({ provider: "gmail" });

    const { container } = render(
      <A2uiConnectorSurfaceCard
        node={root}
        surface={surface}
        onTriggerAction={onTrigger}
      />,
    );

    const brandImg = container.querySelector('img[data-connector-brand="gmail"]');
    expect(brandImg).not.toBeNull();
    expect(brandImg?.getAttribute("src")).toBe("/icons/connectors/gmail.svg");

    expect(await screen.findByText("Primary · Reading & changes")).toBeVisible();
    expect(screen.getByText("kushal@hushh.ai")).toBeVisible();
    expect(screen.getByText("Connected")).toBeVisible();

    const text = container.textContent?.toLowerCase() ?? "";
    expect(text).not.toContain("sandbox");
    expect(text).not.toContain("private pod");
    expect(text).not.toContain("mcp");
    expect(text).not.toContain("scope");

    const addBtn = screen.getByRole("button", { name: "Add another account" });
    fireEvent.click(addBtn);
    expect(onTrigger).toHaveBeenCalledWith("connector.add_account:gmail");
  });

  it("refreshes live when a second Google Calendar account is linked and updates badge to 2 connected", async () => {
    mocks.privateGoogleAccounts.mockResolvedValueOnce([
      {
        accountId: "cal-1",
        email: "kushal@hushh.ai",
        displayName: "Kushal",
        isDefault: true,
        status: "connected",
        grantedScopes: [],
        capabilities: { read: true, manage: true },
        updatedAt: null,
      },
    ]);

    const { surface, root } = buildConnectorSurface({
      provider: "calendar",
      title: "Google Calendar",
    });

    const { container } = render(
      <A2uiConnectorSurfaceCard
        node={root}
        surface={surface}
        onTriggerAction={vi.fn()}
      />,
    );

    expect(container.querySelector('img[data-connector-brand="calendar"]')?.getAttribute("src")).toBe(
      "/icons/connectors/calendar.svg",
    );
    expect(await screen.findByText("Primary · Reading & changes")).toBeVisible();
    expect(screen.getByText("kushal@hushh.ai")).toBeVisible();

    mocks.privateGoogleAccounts.mockResolvedValueOnce([
      {
        accountId: "cal-1",
        email: "kushal@hushh.ai",
        displayName: "Kushal",
        isDefault: true,
        status: "connected",
        grantedScopes: [],
        capabilities: { read: true, manage: true },
        updatedAt: null,
      },
      {
        accountId: "cal-2",
        email: "kushaltrivedi1711@gmail.com",
        displayName: "Kushal Personal",
        isDefault: false,
        status: "connected",
        grantedScopes: [],
        capabilities: { read: true, manage: false },
        updatedAt: null,
      },
    ]);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(PRIVATE_GOOGLE_CONNECTOR_CHANGED, {
          detail: { connector: "calendar" },
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByText("2 connected")).toBeVisible();
    });
    expect(screen.getByText("kushaltrivedi1711@gmail.com")).toBeVisible();
    expect(screen.getByText("Reading only")).toBeVisible();
  });

  const linked = {
    accountId: "first",
    email: "first@example.test",
    isDefault: true,
    status: "connected",
    capabilities: { read: true, manage: true },
  };

  const calendar = { ...linked, connectorId: "calendar", capabilities: { read: true, manage: false } };

  describe("verified Calendar completion", () => {
    const signIn = (ownerId: string) =>
      publishValidatedAuthSessionPrincipal({ ownerId, firebaseUid: ownerId, accountGeneration: 0 });
    beforeEach(() => signIn("owner"));
    afterEach(() => publishValidatedAuthSessionPrincipal(null));

    it("repairs only the owner's failed grant check without sending another turn", async () => {
      mocks.privateGoogleAccounts.mockResolvedValueOnce([calendar])
        .mockRejectedValueOnce(new Error("offline")).mockResolvedValue([linked]);
      const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "permission_required" });
      const trigger = vi.fn();
      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={trigger} />);
      await screen.findByText("Read only");
      await act(async () => { notifyPrivateGoogleConnectorChanged("calendar"); });
      expect(screen.getByText("Check failed")).toBeVisible();
      await act(async () => {
        notifyCalendarConnectionChanged("another-owner");
        notifyCalendarConnectionChanged();
      });
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(2);
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      expect(screen.getByText("Connected")).toBeVisible();
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(3);
      expect(trigger).not.toHaveBeenCalled();
    });

    it.each([true, false])("waits for an in-flight read and keeps a complete grant (success=%s)", async success => {
      let finish!: () => void;
      mocks.privateGoogleAccounts.mockReturnValueOnce(new Promise((resolve, reject) => {
        finish = () => success ? resolve([linked]) : reject(new Error("offline"));
      })).mockRejectedValue(new Error("still offline"));
      const { surface, root } = buildConnectorSurface({ provider: "calendar" });
      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
      await waitFor(() => expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(1));
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(1);
      await act(async () => { finish(); });
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(success ? 1 : 2);
      expect(screen.getByText(success ? "Connected" : "Check failed")).toBeVisible();
    });

    it.each(["empty", "read-only"])("rechecks a stale %s delivery once after owner completion", async state => {
      const stale = state === "empty" ? [] : [calendar];
      mocks.privateGoogleAccounts.mockResolvedValueOnce([calendar])
        .mockResolvedValueOnce(stale).mockResolvedValue([linked]);
      const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "permission_required" });
      const trigger = vi.fn();
      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={trigger} />);
      await screen.findByText("Read only");
      await act(async () => { notifyPrivateGoogleConnectorChanged("calendar"); });
      expect(screen.getByText(state === "empty" ? "Not connected" : "Read only")).toBeVisible();
      await act(async () => { notifyCalendarConnectionChanged("other"); });
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(2);
      await act(async () => {
        notifyCalendarConnectionChanged("owner");
        notifyCalendarConnectionChanged("owner");
      });
      expect(screen.getByText("Connected")).toBeVisible();
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(3);
      expect(trigger).not.toHaveBeenCalled();
    });

    it.each(["reauth", "missing-read", "persistent", "missing-secondary"])(
      "refreshes a stale Calendar delivery only once for the verified owner (%s)", async mode => {
        const other = { ...linked, accountId: "second", email: "second@example.test", isDefault: false };
        const stale = mode === "missing-secondary" ? [linked] : [linked, mode === "missing-read"
          ? { ...other, capabilities: { read: false, manage: true } }
          : { ...other, status: "needs_reauth" }];
        mocks.privateGoogleAccounts.mockResolvedValueOnce([calendar]).mockResolvedValueOnce(stale)
          .mockResolvedValue(mode === "persistent" ? stale : [linked, other]);
        const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "permission_required" });
        const trigger = vi.fn();
        render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={trigger} />);
        await screen.findByText("Read only");
        await act(async () => { notifyPrivateGoogleConnectorChanged("calendar", "changed"); });
        await act(async () => { notifyCalendarConnectionChanged("other"); });
        expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(2);
        await act(async () => { notifyCalendarConnectionChanged("owner"); });
        await act(async () => { notifyCalendarConnectionChanged("owner"); });
        expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(3);
        expect(screen.getAllByText(mode === "persistent" ? "Reconnect needed" : "2 connected")[0]).toBeVisible();
        expect(trigger).not.toHaveBeenCalled();
      },
    );

    it("keeps a confirmed read-only grant and bounds repeated completion notifications", async () => {
      mocks.privateGoogleAccounts.mockResolvedValue([calendar]);
      const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "permission_required" });
      const trigger = vi.fn();
      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={trigger} />);
      await screen.findByText("Read only");
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Read only")).toBeVisible();
      expect(screen.queryByText("Connected")).toBeNull();
      expect(trigger).not.toHaveBeenCalled();
    });

    it("lets a newer revocation supersede an in-flight completion retry", async () => {
      let finish!: () => void;
      mocks.privateGoogleAccounts.mockResolvedValueOnce([calendar])
        .mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([linked]); }))
        .mockResolvedValue([{ ...calendar, status: "needs_reauth" }]);
      const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "permission_required" });
      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
      await screen.findByText("Read only");
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      await act(async () => { notifyPrivateGoogleConnectorChanged("calendar"); });
      await act(async () => { finish(); });
      expect(screen.getAllByText("Reconnect needed")[0]).toBeVisible();
      expect(screen.queryByText("Connected")).toBeNull();
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(3);
    });

    it("keeps a manual check available after the single retry fails", async () => {
      mocks.privateGoogleAccounts.mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error("offline")).mockResolvedValue([calendar]);
      const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "permission_required" });
      const trigger = vi.fn();
      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={trigger} />);
      await screen.findByText("Not connected");
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(await screen.findByText("Read only")).toBeVisible();
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(3);
      expect(trigger).not.toHaveBeenCalled();
    });

    it("discards a late completion read after vault rotation", async () => {
      let finish!: () => void;
      mocks.privateGoogleAccounts.mockResolvedValueOnce([])
        .mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([linked]); }))
        .mockResolvedValue([]);
      const { surface, root } = buildConnectorSurface({ provider: "calendar" });
      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
      await screen.findByText("Not connected");
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(2);
      await act(async () => { advanceVaultSessionEpoch(); });
      await act(async () => { finish(); });
      expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(3);
      expect(screen.getByText("Not connected")).toBeVisible();
      expect(screen.queryByText(linked.email)).toBeNull();
    });

    it("discards an old owner's late retry when the principal changes", async () => {
      let finish!: () => void;
      mocks.privateGoogleAccounts.mockRejectedValueOnce(new Error("offline"))
        .mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([linked]); }))
        .mockResolvedValue([]);
      const { surface, root } = buildConnectorSurface({ provider: "calendar" });
      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
      await screen.findByText("Check failed");
      await act(async () => { notifyCalendarConnectionChanged("owner"); });
      await act(async () => { signIn("other-owner"); });
      await act(async () => { finish(); });
      expect(screen.getByText("Not connected")).toBeVisible();
      expect(screen.queryByText(linked.email)).toBeNull();
    });
  });

  it("keeps Calendar read-only until the refreshed grant includes both permissions", async () => {
    mocks.privateGoogleAccounts.mockResolvedValue([calendar]);
    const { surface, root } = buildConnectorSurface({
      provider: "calendar", status: "permission_required",
      actions: [{ label: "Review access", intent: "connector.open_hub:calendar" }],
    });
    const trigger = vi.fn();
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={trigger} />);
    expect(await screen.findByText("Primary · Reading only")).toBeVisible();
    await act(async () => { notifyPrivateGoogleConnectorChanged("calendar", "changed"); });
    expect(screen.getByText("Read only")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Review access" }));
    expect(trigger).toHaveBeenCalledWith("connector.open_hub:calendar");
    mocks.privateGoogleAccounts.mockResolvedValue([{ ...calendar, capabilities: { read: true, manage: true } }]);
    await act(async () => { notifyPrivateGoogleConnectorChanged("calendar", "changed"); });
    expect(screen.getByText("Primary · Reading & changes")).toBeVisible();
    expect(screen.queryByText("Read only")).toBeNull();
    expect(screen.getByText("Connected")).toBeVisible();
  });

  it("shows the current Calendar grant when reopening an old permission card", async () => {
    mocks.privateGoogleAccounts.mockResolvedValue([{
      ...calendar, custody: "hub", credentialId: null, capabilities: { read: true, manage: true },
    }]);
    const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "permission_required" });
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
    expect(await screen.findByText("Connected")).toBeVisible();
    expect(screen.getByText("Primary · Reading & changes")).toBeVisible();
    expect(screen.getByRole("button", { name: "Review access" })).toBeVisible();
  });

  it("never promotes a failed Calendar read on a grant notification", async () => {
    mocks.privateGoogleAccounts.mockResolvedValue([linked]);
    const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "unavailable" });
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
    await screen.findByText("Access unverified");
    await act(async () => { notifyPrivateGoogleConnectorChanged("calendar", "changed"); });
    expect(screen.getByText("Access unverified")).toBeVisible();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.getByRole("button", { name: "Review access" })).toBeVisible();
  });

  it.each(["connected", "needs_reauth"])("keeps hosted Calendar %s rows on review only", async status => {
    mocks.privateGoogleAccounts.mockResolvedValue([{ ...calendar, custody: "hub", credentialId: null, status }]);
    const { surface, root } = buildConnectorSurface({
      provider: "calendar", status: status === "connected" ? "connected" : "reconnect_required",
      actions: [
        { label: "Reconnect", intent: "connector.reconnect:calendar" },
        { label: "Add another account", intent: "connector.add_account:calendar" },
      ],
    });
    const trigger = vi.fn();
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={trigger} />);
    await screen.findByText(calendar.email);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Review access" }));
    expect(trigger).toHaveBeenCalledWith("connector.open_hub:calendar");
  });

  it("offers an account check after a Calendar lookup failure without escalating manage-only access", async () => {
    mocks.privateGoogleAccounts.mockRejectedValueOnce(new Error("inventory unavailable"))
      .mockResolvedValue([{ ...calendar, capabilities: { read: false, manage: true } }]);
    const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "permission_required" });
    const trigger = vi.fn();
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={trigger} />);
    expect(await screen.findByText("Check failed")).toBeVisible();
    expect(screen.queryByText(calendar.email)).toBeNull();
    expect(screen.getByRole("button", { name: "Review access" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Access unverified")).toBeVisible();
    await act(async () => { notifyPrivateGoogleConnectorChanged("calendar", "changed"); });
    expect(screen.getByText(/Read access not granted/)).toBeVisible();
    expect(screen.queryByText(/^(Connected|Read only)$/)).toBeNull();
    expect(trigger).not.toHaveBeenCalled();
  });

  it("does not apply another account's scheduling permission to the primary Calendar", async () => {
    mocks.privateGoogleAccounts.mockResolvedValue([
      calendar, { ...linked, accountId: "second", email: "second@example.test", isDefault: false },
    ]);
    const { surface, root } = buildConnectorSurface({ provider: "calendar", status: "permission_required" });
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
    await screen.findByText(/Primary · Reading only/);
    await act(async () => { notifyPrivateGoogleConnectorChanged("calendar", "changed"); });
    expect(screen.queryByText("2 connected")).toBeNull();
    expect(screen.getByRole("button", { name: "Review access" })).toBeVisible();
  });

  it.each([false, true])("never implies read access from manage=%s", async (manage) => {
    mocks.privateGoogleAccounts.mockResolvedValue([
      { ...linked, capabilities: { read: false, manage } },
    ]);
    const { surface, root } = buildConnectorSurface();
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
    expect(await screen.findByText(/Read access not granted/)).toBeVisible();
    expect(screen.queryByText(/Reading|^Connected$/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Add another account" })).toBeNull();
  });

  it.each(["connect_required", "permission_required", "unavailable"])(
    "distinguishes linked accounts from a failed request (%s)",
    async (status) => {
      mocks.privateGoogleAccounts.mockResolvedValue([
        linked,
        { ...linked, accountId: "second", email: "second@example.test", isDefault: false },
      ]);
      const { surface, root } = buildConnectorSurface({ status });
      const onTrigger = vi.fn();
      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={onTrigger} />);
      expect(await screen.findByText("second@example.test")).toBeVisible();
      expect(screen.getByText("Access unverified")).toBeVisible();
      expect(screen.getByText(/Accounts checked/)).toBeVisible();
      expect(screen.queryByText("2 connected")).toBeNull();
      expect(screen.queryByText("Add another account")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Review access" }));
      expect(onTrigger).toHaveBeenCalledWith("connector.open_hub:gmail");
    },
  );

  describe("a card that was used to connect", () => {
    const connectCard = (cardId: string) => {
      const { surface, root } = buildConnectorSurface({
        status: "connect_required", rows: [],
        actions: [{ label: "Connect Gmail", intent: "connector.connect:gmail", variant: "primary" }],
      });
      return <A2uiConnectorSurfaceCard cardId={cardId} node={root} surface={surface} onTriggerAction={vi.fn()} />;
    };
    const connect = async (cardId: string) => {
      mocks.privateGoogleAccounts.mockResolvedValueOnce([]).mockResolvedValue([linked]);
      const view = render(connectCard(cardId));
      expect(await screen.findByRole("button", { name: "Connect Gmail" })).toBeVisible();
      await act(async () => { notifyPrivateGoogleConnectorChanged("gmail", "changed"); });
      expect(await screen.findByText("Connected")).toBeVisible();
      return view;
    };
    beforeEach(() => {
      window.localStorage.clear();
      publishValidatedAuthSessionPrincipal({ ownerId: "owner", firebaseUid: "owner", accountGeneration: 0 });
    });
    afterEach(() => publishValidatedAuthSessionPrincipal(null));

    it("settles into Connected with Manage and Add another account, and stays so after a renewal and a reload", async () => {
      const view = await connect("connector_gmail_1");
      expect(screen.getByRole("button", { name: "Manage" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Add another account" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Connect Gmail" })).toBeNull();

      await act(async () => { advanceVaultSessionEpoch({ renewal: true }); });
      expect(await screen.findByText("Connected")).toBeVisible();

      view.unmount();
      render(connectCard("connector_gmail_1"));
      expect(await screen.findByText("Connected")).toBeVisible();
      expect(screen.getByRole("button", { name: "Add another account" })).toBeVisible();
    });

    it("still follows the live accounts when access is later taken away", async () => {
      const view = await connect("connector_gmail_1");
      view.unmount();
      mocks.privateGoogleAccounts.mockResolvedValue([{ ...linked, status: "needs_reauth" }]);
      render(connectCard("connector_gmail_1"));
      expect(await screen.findByRole("button", { name: "Reconnect Gmail" })).toBeVisible();
      cleanup();
      mocks.privateGoogleAccounts.mockResolvedValue([]);
      render(connectCard("connector_gmail_1"));
      expect(await screen.findByText("Not connected")).toBeVisible();
      expect(screen.queryByText("Connected")).toBeNull();
    });

    it("does not vouch for another card or another person", async () => {
      (await connect("connector_gmail_1")).unmount();
      const other = render(connectCard("connector_gmail_2"));
      expect(await screen.findByText("Access unverified")).toBeVisible();
      other.unmount();
      publishValidatedAuthSessionPrincipal({ ownerId: "someone-else", firebaseUid: "someone-else", accountGeneration: 0 });
      render(connectCard("connector_gmail_1"));
      expect(await screen.findByText("Access unverified")).toBeVisible();
    });
  });

  it("discards an old success on lookup failure and checks again without sending a turn", async () => {
    mocks.privateGoogleAccounts.mockResolvedValueOnce([linked]).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([]);
    const { surface, root } = buildConnectorSurface();
    const onTrigger = vi.fn();
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={onTrigger} />);
    expect(await screen.findByText("Connected")).toBeVisible();
    await act(async () => { window.dispatchEvent(new Event(PRIVATE_GOOGLE_CONNECTOR_CHANGED)); });
    expect(await screen.findByText("Check failed")).toBeVisible();
    expect(screen.queryByText(/connected|Reading|Accounts checked|example.test/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Not connected")).toBeVisible();
    expect(screen.getByRole("button", { name: "Connect Gmail" })).toBeVisible();
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("does not let a late account response replace a newer revocation", async () => {
    let finish!: (accounts: typeof linked[]) => void;
    mocks.privateGoogleAccounts.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce([{ ...linked, status: "needs_reauth" }]);
    const { surface, root } = buildConnectorSurface();
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
    await waitFor(() => expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Connected")).toBeNull();
    await act(async () => { window.dispatchEvent(new Event(PRIVATE_GOOGLE_CONNECTOR_CHANGED)); });
    await act(async () => { finish([linked]); });
    expect(screen.getByRole("button", { name: "Reconnect Gmail" })).toBeVisible();
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("requires evidence before clearing a request to reconnect", async () => {
    mocks.privateGoogleAccounts.mockResolvedValueOnce([linked]).mockRejectedValueOnce(new Error("offline"));
    const { surface, root } = buildConnectorSurface({ status: "reconnect_required" });
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "Reconnect Gmail" })).toBeVisible();
    await act(async () => { window.dispatchEvent(new Event(PRIVATE_GOOGLE_CONNECTOR_CHANGED)); });
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  });

  it("treats a recheck as a read, and deduplicates both Gmail grant notifications", async () => {
    mocks.privateGoogleAccounts.mockResolvedValue([linked]);
    const { surface, root } = buildConnectorSurface({ status: "reconnect_required" });
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
    expect(await screen.findByText("first@example.test")).toBeVisible();
    await act(async () => { notifyPrivateGoogleConnectorChanged("gmail", "recheck"); });
    expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Reconnect Gmail" })).toBeVisible();
    await act(async () => { notifyPrivateGoogleConnectorChanged("gmail", "changed"); });
    expect(mocks.privateGoogleAccounts).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Connected")).toBeVisible();
  });

  it("routes a revoked secondary account through the account picker", async () => {
    mocks.privateGoogleAccounts.mockResolvedValue([
      linked,
      { ...linked, accountId: "second", email: "second@example.test", isDefault: false, status: "needs_reauth" },
    ]);
    const { surface, root } = buildConnectorSurface();
    const onTrigger = vi.fn();
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={onTrigger} />);
    expect((await screen.findAllByText("Reconnect needed"))[0]).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect Gmail" }));
    expect(onTrigger).toHaveBeenCalledWith("connector.open_hub:gmail");
  });

  it("preserves custody restrictions without querying or offering local sign-in", async () => {
    const { surface, root } = buildConnectorSurface({
      provider: "contacts",
      status: "owner_cloud_required",
      actions: [{ label: "Deployment settings", intent: "connector.open_hub:contacts" }],
    });
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
    expect(screen.getByText("Owner cloud required")).toBeVisible();
    expect(screen.getByRole("button", { name: "Deployment settings" })).toBeVisible();
    expect(mocks.privateGoogleAccounts).not.toHaveBeenCalled();
  });

  it("shows Signing in state and invokes onCancelPendingAction when Cancel is clicked", async () => {
    mocks.privateGoogleAccounts.mockResolvedValue([]);
    const onCancel = vi.fn();
    const { surface, root } = buildConnectorSurface({
      provider: "drive",
      status: "connect_required",
      title: "Connect Google Drive",
      rows: [],
      actions: [{ label: "Connect Google Drive", intent: "connector.connect:drive", variant: "primary" }],
    });

    const { container } = render(
      <A2uiConnectorSurfaceCard
        node={root}
        surface={surface}
        pendingIntent="connector.connect:drive"
        onTriggerAction={vi.fn()}
        onCancelPendingAction={onCancel}
      />,
    );

    expect(
      container.querySelector('img[data-connector-brand="google_drive"]')?.getAttribute("src"),
    ).toBe("/icons/connectors/drive.svg");
    expect(screen.getAllByText("Signing in…").length).toBeGreaterThanOrEqual(1);

    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    fireEvent.click(cancelBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe("first connection (UAT-11, UAT-14)", () => {
  beforeEach(() => {
    mocks.privateGoogleAccounts.mockReset();
    publishValidatedAuthSessionPrincipal({ ownerId: "owner", firebaseUid: "owner", accountGeneration: 0 });
  });
  afterEach(() => publishValidatedAuthSessionPrincipal(null));

  it.each(["gmail", "calendar"])("a %s card with nothing linked shows one line and one Connect button", async (provider) => {
    mocks.privateGoogleAccounts.mockResolvedValue([]);
    const { surface, root } = buildConnectorSurface({
      provider,
      status: "connect_required",
      rows: [],
      actions: [
        { label: "Manage", intent: `connector.open_hub:${provider}`, variant: "outline" },
        { label: "Refresh", intent: `connector.refresh:${provider}`, variant: "outline" },
        { label: provider === "gmail" ? "Connect Gmail" : "Connect Google Calendar", intent: `connector.connect:${provider}`, variant: "primary" },
      ],
    });
    render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);
    await screen.findByText("Not connected");
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual([provider === "gmail" ? "Connect Gmail" : "Connect Google Calendar"]);
    expect(screen.queryByText(/Accounts checked/)).toBeNull();
    expect(screen.getByText(provider === "gmail" ? "Lets One read, organize and send mail from the account you pick." : /to continue\.$/)).toBeVisible();
  });

  it("renders Stripe Paying metadata and zero-charge copy instead of Seller Payouts", () => {
    const onTrigger = vi.fn();
    const { surface, root } = buildConnectorSurface({
      provider: "stripe_paying",
      status: "connect_required",
      title: "Connect Stripe Paying to continue",
      rows: [],
      actions: [
        {
          label: "Connect payment method",
          intent: "connector.connect:stripe_paying",
          variant: "primary",
        },
      ],
    });

    const { container } = render(
      <A2uiConnectorSurfaceCard
        node={root}
        surface={surface}
        onTriggerAction={onTrigger}
      />,
    );

    expect(container.querySelector('img[data-connector-brand="stripe"]')?.getAttribute("src")).toBe(
      "/icons/connectors/stripe.svg",
    );
    expect(
      screen.getByText(
        "Connect a payment method to prepare bill and subscription payments. Nothing is charged before you tap confirm.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("Receive payouts")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Connect payment method" }));
    expect(onTrigger).toHaveBeenCalledWith("connector.connect:stripe_paying");
  });
});
