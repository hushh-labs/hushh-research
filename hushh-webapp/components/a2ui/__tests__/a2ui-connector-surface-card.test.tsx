import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
import {
  applyA2uiMessage,
  ONE_A2UI_CATALOG,
  type A2uiComponent,
  type A2uiSurfaces,
} from "@/lib/a2ui/surface-store";
import { PRIVATE_GOOGLE_CONNECTOR_CHANGED } from "@/lib/services/private-google-connections";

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
