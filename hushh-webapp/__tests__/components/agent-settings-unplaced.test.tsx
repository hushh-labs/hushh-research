/** A person who never chose a tier reads "Not chosen yet" and is sent to choose, never "Shared". */
import { render, renderHook, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { AgentSettingsPanel } from "@/components/profile/agent-settings-panel";
import { useAgentSettingsController } from "@/components/profile/use-agent-settings-controller";
import { useNativeAgentSettings } from "@/components/profile/use-native-agent-settings";
import { NO_UPDATE } from "@/lib/feed/use-agent-deployment-follow";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

const mocks = vi.hoisted(() => ({ follow: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/lib/feed/use-agent-deployment-follow", async (original) => ({
  ...(await original<object>()),
  useAgentDeploymentFollow: mocks.follow,
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { uid: "owner" } }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultOwnerToken: null }) }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: {} }));

beforeEach(() => {
  vi.clearAllMocks();
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner");
  mocks.follow.mockReturnValue({
    status: { hostingMode: "unplaced" },
    update: NO_UPDATE,
    refresh: vi.fn(),
  });
});

it("labels an unplaced person honestly and offers Confidential Sandbox without Hussh Shared", () => {
  render(<AgentSettingsPanel kind="hosting" userId="owner" />);
  expect(screen.getByText("Not chosen yet")).toBeInTheDocument();
  expect(screen.queryByText("Current")).toBeNull();
  expect(screen.queryByText("Hussh Shared")).toBeNull();
  expect(screen.getByText("Hussh Confidential Sandbox")).toBeInTheDocument();
});

it("tells an unplaced person updates come after setup", () => {
  render(<AgentSettingsPanel kind="software-updates" userId="owner" />);
  expect(screen.getByText("Available after setup finishes")).toBeInTheDocument();
});

it.each(["unplaced", "pending"])("keeps disabled BYOC non-actionable for %s while Sandbox remains available", (mode) => {
  mocks.follow.mockReturnValue({ status: { hostingMode: mode, featureEnabled: false }, update: NO_UPDATE, refresh: vi.fn() });
  render(<AgentSettingsPanel userId="owner" kind="hosting" />);
  expect(screen.getByText("Bring your own cloud")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Bring your own cloud/ })).toBeNull();
  expect(screen.queryByText("Hussh Shared")).toBeNull();
  expect(screen.getByRole("button", { name: /Hussh Confidential Sandbox/ })).toBeInTheDocument();
});

it.each([false, true])("native Hosting respects setup availability %s while Confidential Sandbox remains reachable", (featureEnabled) => {
  mocks.follow.mockReturnValue({ status: { hostingMode: "unplaced", featureEnabled }, update: NO_UPDATE, refresh: vi.fn() });
  const { result } = renderHook(() => useNativeAgentSettings(
    useAgentSettingsController({ kind: "hosting", userId: "owner" }), true, "owner", vi.fn(),
  ));
  const choices = result.current.pages[0].sections.find(section => section.id === "hosting-choices-section")!.rows;
  expect(choices.find(row => row.id === "hosting-shared")).toBeUndefined();
  const cloud = choices.find(row => row.id === "hosting-own-cloud")!;
  expect(cloud.readOnly === true).toBe(!featureEnabled);
  expect(Boolean(cloud.chevron)).toBe(featureEnabled);
  expect(result.current.rows.has("hosting-own-cloud")).toBe(featureEnabled);
  expect(result.current.rows.has("hosting-pods")).toBe(true);
});
