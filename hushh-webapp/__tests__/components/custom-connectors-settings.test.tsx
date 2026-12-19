import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { CustomConnectorsSettings, type CustomConnectorSettingsModel } from "@/components/agent/custom-connectors-settings";
import { loadCustomConnectorConfigurations, loadCustomConnectorSnapshot, saveCustomConnectorConfiguration, removeCustomConnectorConfiguration } from "@/lib/connections/custom-connector-configuration";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { ExternalConnectorService, McpCatalogAuthenticationError } from "@/lib/services/external-connector-service";
import { Capacitor } from "@capacitor/core";
import { HushhOAuthReturn, isNativeCustomConnectorReturnUri } from "@/lib/capacitor/oauth-return";
import { rememberRefreshedMcpCatalog } from "@/lib/connections/custom-mcp-catalog-handoff";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { morphyToast } from "@hushh/morphy/ui/morphy";
vi.mock("@/lib/services/external-connector-service", () => ({
  ExternalConnectorService: { refreshMcpCatalog: vi.fn(), verifyStripeAccount: vi.fn(), privateMcpOAuth: vi.fn() },
  McpCatalogAuthenticationError: class extends Error {},
}));
vi.mock("@/lib/capacitor/oauth-return", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/capacitor/oauth-return")>()),
  HushhOAuthReturn: { openAuthorization: vi.fn() },
}));

vi.mock("@/lib/connections/custom-connector-configuration", async (importOriginal) => {
  const loadCustomConnectorConfigurations = vi.fn();
  return {
    loadCustomConnectorConfigurations,
    bearerAuthorizationValue: (await importOriginal<typeof import("@/lib/connections/custom-connector-configuration")>()).bearerAuthorizationValue,
    isVaultOwnerCredential: (value: string) => /^(?:\S+\s+)?HCT:/i.test(value.trim()),
    loadCustomConnectorSnapshot: vi.fn(async (...args) => ({
      configurations: await loadCustomConnectorConfigurations(...args),
      invalid: [],
    })),
    saveCustomConnectorConfiguration: vi.fn(),
    removeCustomConnectorConfiguration: vi.fn(),
    removeInvalidCustomConnectorConfiguration: vi.fn(),
  };
});
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: { promise: vi.fn(), promiseText: vi.fn() } }));
vi.mock("@hushh/morphy/ui/button", () => ({ Button: ({ children, size, variant: _v, effect: _e, ...props }: any) => <button data-size={size} {...props}>{children}</button> }));
const access = { userId: "synthetic-owner", vaultKey: "synthetic-key", vaultOwnerToken: "synthetic-owner-token" };
beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  publishValidatedAuthSessionOwner(access.userId);
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([]);
  vi.mocked(loadCustomConnectorSnapshot).mockImplementation(async (ownerAccess) => ({
    configurations: await loadCustomConnectorConfigurations(ownerAccess), invalid: [],
  }));
  vi.mocked(saveCustomConnectorConfiguration).mockImplementation(async (_access, record) => record);
  vi.mocked(ExternalConnectorService.verifyStripeAccount).mockResolvedValue({ toolingConnected: true,
    accountVerified: false, environmentVerified: false, accountToolsAvailable: false,
    capability: "documentation_only", nextStep: "authenticated_account_contract_required",
    managementPath: "/one/profile/connectors", verificationState: "unsupported" });
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockResolvedValue([{ id: "mcp_" + "b".repeat(40), name: "search", revision: "rev1", fingerprint: "c".repeat(64), permission: "ask_first" }]);
});

it("retains one custom setup owner across renderer changes and revokes replaced or unmounted commands", async () => {
  let model!: CustomConnectorSettingsModel;
  const body = (visible: boolean) => <CustomConnectorsSettings access={access} render={(value, web) => { model = value; return visible ? web : null; }} />;
  const view = render(body(true));
  await waitFor(() => expect(model.status).toBe("ready"));
  const previous = model;
  act(() => model.openEditor());
  const draft = { ...model.draft, name: "Synthetic native setup", endpoint: "https://example.com/mcp", credential: "synthetic-private-input" };
  expect(previous.changeDraft(draft)).toBe(false);
  const revision = model.inputRevision();
  act(() => { expect(model.changeDraft(draft, revision)).toBe(true); });
  expect(model.changeDraft({ ...draft, name: "Stale readback" }, revision)).toBe(false);
  view.rerender(body(false));
  expect(model.draft).toEqual(draft);
  view.rerender(body(true));
  expect(screen.getByLabelText("Name")).toHaveValue(draft.name);
  expect(screen.getByLabelText("Access token (optional)")).toHaveValue(draft.credential);
  expect(loadCustomConnectorSnapshot).toHaveBeenCalledOnce();
  const native = model.nativeEditor;
  act(() => { model.nativeEditor.changeDraft({ ...draft, name: "Final native input" }); });
  expect(model.nativeEditor.current).toBe(native.current);
  // UIKit may finish Cancel after a compatible content update. The same
  // editor can close; that callback must not close a subsequently reopened one.
  act(() => native.cancelEditor());
  expect(model.editing).toBe(false);
  act(() => model.openEditor());
  expect(native.current()).toBe(false);
  act(() => native.cancelEditor());
  expect(model.editing).toBe(true);
  const retired = model;
  view.unmount();
  expect(retired.changeDraft(draft)).toBe(false);
  expect(await retired.save()).toBe(false);
  expect(ExternalConnectorService.refreshMcpCatalog).not.toHaveBeenCalled();
  expect(saveCustomConnectorConfiguration).not.toHaveBeenCalled();
});

it.each(["lock", "renewal"] as const)("fences an unsettled setup through %s using live unlock authority, not a React snapshot", async transition => {
  let liveKey: string | null = access.vaultKey, liveToken: string | null = access.vaultOwnerToken;
  let model!: CustomConnectorSettingsModel;
  const isAccessCurrent = () => liveKey === access.vaultKey && Boolean(liveToken);
  const latest = (value = access) => <CustomConnectorsSettings access={value} isAccessCurrent={isAccessCurrent}
    render={current => { model = current; return null; }} />;
  let resolveCatalog!: (value: any[]) => void;
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockImplementationOnce(() => new Promise(resolve => { resolveCatalog = resolve; }));
  const published: any[] = [];
  vi.mocked(loadCustomConnectorConfigurations).mockImplementation(async () => [...published]);
  vi.mocked(saveCustomConnectorConfiguration).mockImplementation(async (_access, record, _confirmation, _revision, mayPublish) => {
    if (mayPublish && !mayPublish()) throw new Error("session_changed");
    published.push(record); return record;
  });
  const view = render(latest());
  await waitFor(() => expect(model.status).toBe("ready"));
  act(() => model.openEditor());
  act(() => { model.changeDraft({ ...model.draft, name: "Synthetic server", endpoint: "https://example.com/mcp" }); });
  const owner = model.current;
  let saving!: ReturnType<CustomConnectorSettingsModel["save"]>;
  act(() => { saving = model.save(); });
  await waitFor(() => expect(ExternalConnectorService.refreshMcpCatalog).toHaveBeenCalledOnce());
  if (transition === "lock") { liveKey = null; liveToken = null; }
  else liveToken = "synthetic-renewed-owner-token";
  advanceVaultSessionEpoch(); // The real context advances this on both paths.
  expect(model.current()).toBe(transition === "renewal"); // Before any React commit.
  if (transition === "renewal") {
    view.rerender(latest({ ...access, vaultOwnerToken: liveToken! }));
    expect(model.current).toBe(owner);
    expect(model.draft.name).toBe("Synthetic server"); expect(model.busy).toBe(true);
    await act(async () => { await model.save(); });
    expect(ExternalConnectorService.refreshMcpCatalog).toHaveBeenCalledOnce();
  }
  await act(async () => {
    resolveCatalog([{ id: "mcp_" + "b".repeat(40), name: "search", revision: "rev1", fingerprint: "c".repeat(64), permission: "ask_first" }]);
    await saving;
  });
  expect(published).toHaveLength(transition === "renewal" ? 1 : 0);
  if (transition === "renewal") {
    await waitFor(() => expect(model.busy).toBe(false));
    await waitFor(() => expect(loadCustomConnectorSnapshot).toHaveBeenLastCalledWith({ ...access, vaultOwnerToken: liveToken }, true));
    expect(model.editing).toBe(false);
  } else {
    view.rerender(latest({ ...access, vaultKey: "", vaultOwnerToken: "" }));
    expect(model.draft.name).toBe("");
  }
});

it("admits only the app-owned HTTPS return for native connector sign-in", () => {
  expect(isNativeCustomConnectorReturnUri("https://one.hushh.ai/one/profile/connectors/oauth/return")).toBe(true);
  expect(isNativeCustomConnectorReturnUri("https://stage.one.hussh.ai/one/profile/connectors/oauth/return")).toBe(true);
  expect(isNativeCustomConnectorReturnUri("http://localhost:3001/one/profile/connectors/oauth/return")).toBe(false);
  expect(isNativeCustomConnectorReturnUri("https://one.hushh.ai.evil.example/one/profile/connectors/oauth/return")).toBe(false);
  expect(isNativeCustomConnectorReturnUri("https://one.hushh.ai/one/profile/connectors/oauth/return?code=leaked")).toBe(false);
});

it("opens native custom OAuth only after owner-bound recovery is ready", async () => {
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "none" as const }, oauthRegistration: { issuer: "https://auth.example", clientId: "synthetic-client", tokenEndpointAuthMethod: "none" as const } };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  const callback = "https://one.hushh.ai/one/profile/connectors/oauth/return";
  vi.mocked(ExternalConnectorService.privateMcpOAuth).mockResolvedValue({ attemptId: "a".repeat(43), authorizeUrl: "https://auth.example/authorize", redirectUri: callback });
  const prepare = vi.fn().mockResolvedValue("ready");
  render(<CustomConnectorsSettings access={access} onPrepareRecovery={prepare} />);
  fireEvent.click(await screen.findByRole("button", { name: "Sign in to Synthetic" }));
  await waitFor(() => expect(HushhOAuthReturn.openAuthorization).toHaveBeenCalledWith({
    authorizeUrl: "https://auth.example/authorize", redirectUri: callback,
    attemptId: "a".repeat(43), expectedUserId: access.userId,
  }));
  expect(prepare).toHaveBeenCalledOnce();
});

it("refuses a native callback that cannot return to this app", async () => {
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "none" as const }, oauthRegistration: { issuer: "https://auth.example", clientId: "synthetic-client", tokenEndpointAuthMethod: "none" as const } };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  vi.mocked(ExternalConnectorService.privateMcpOAuth).mockResolvedValueOnce({ attemptId: "a".repeat(43), authorizeUrl: "https://auth.example/authorize", redirectUri: "http://localhost:3001/one/profile/connectors/oauth/return" }).mockResolvedValueOnce(null);
  const prepare = vi.fn();
  render(<CustomConnectorsSettings access={access} onPrepareRecovery={prepare} />);
  fireEvent.click(await screen.findByRole("button", { name: "Sign in to Synthetic" }));
  await waitFor(() => expect(ExternalConnectorService.privateMcpOAuth).toHaveBeenCalledTimes(2));
  expect(prepare).not.toHaveBeenCalled();
  expect(HushhOAuthReturn.openAuthorization).not.toHaveBeenCalled();
});

it("verifies tools before saving through the vault", async () => {
  render(<CustomConnectorsSettings access={access} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Add connector" })).not.toBeDisabled());
  expect(screen.getByRole("button", { name: "Add connector" })).toHaveAttribute("data-size", "compact");
  fireEvent.click(screen.getByRole("button", { name: "Add connector" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Synthetic server" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://example.com/mcp" } });
  fireEvent.change(screen.getByLabelText("Access token (optional)"), { target: { value: "Bearer synthetic" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await screen.findByText("1 tools discovered");
  expect(ExternalConnectorService.refreshMcpCatalog).toHaveBeenCalledOnce();
  expect(saveCustomConnectorConfiguration).toHaveBeenCalledOnce();
  expect(vi.mocked(saveCustomConnectorConfiguration).mock.calls[0][2]).toMatchObject({ confirmedByUser: true });
  expect(document.body.textContent).not.toContain("Bearer synthetic");
});

it("keeps a failed connection draft and does not save it", async () => {
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockRejectedValue(new Error("synthetic failure"));
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Unreachable" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://example.com/mcp" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(ExternalConnectorService.refreshMcpCatalog).toHaveBeenCalledOnce());
  expect(saveCustomConnectorConfiguration).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Name")).toHaveValue("Unreachable");
});

it("rejects a vault-owner token locally with a specific safe error", async () => {
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Synthetic" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://example.com/mcp" } });
  fireEvent.change(screen.getByLabelText("Access token (optional)"), { target: { value: "HCT:synthetic.signature" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(morphyToast.promiseText).toHaveBeenCalledOnce());
  const [operation, options] = vi.mocked(morphyToast.promiseText).mock.calls[0];
  let failure: unknown;
  try { await operation; } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error);
  expect((options.error as (error: unknown) => string)(failure)).toContain("Vault tokens cannot connect other servers");
  expect(ExternalConnectorService.refreshMcpCatalog).not.toHaveBeenCalled();
  expect(saveCustomConnectorConfiguration).not.toHaveBeenCalled();
});

it("points an auth-page URL failure to the server endpoint", async () => {
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockRejectedValue(new Error("synthetic failure"));
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Synthetic" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://example.com/mcp/auth" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(morphyToast.promiseText).toHaveBeenCalledOnce());
  const [operation, options] = vi.mocked(morphyToast.promiseText).mock.calls[0];
  await expect(operation).rejects.toThrow("synthetic failure");
  expect((options.error as (error: unknown) => string)(new Error("synthetic"))).toContain("sign-in URL");
  expect(saveCustomConnectorConfiguration).not.toHaveBeenCalled();
});

it("saves an OAuth challenge only as sign-in pending, never as connected", async () => {
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockRejectedValue(new McpCatalogAuthenticationError());
  render(<CustomConnectorsSettings access={access} onPrepareRecovery={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "GitHub" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://api.githubcopilot.com/mcp/" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await screen.findByText("Sign in needed");
  expect(screen.getByRole("button", { name: "Sign in to GitHub" })).toBeEnabled();
  expect(screen.queryByText(/tools discovered/)).toBeNull();
});

it.each(["https://example.com/mcp", "https://example.com/mcp/auth"])(
  "does not save a rejected supplied credential for %s and says the token was refused", async (endpoint) => {
    vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockRejectedValue(new McpCatalogAuthenticationError());
    render(<CustomConnectorsSettings access={access} onPrepareRecovery={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Rejected" } });
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: endpoint } });
    fireEvent.change(screen.getByLabelText("Access token (optional)"), { target: { value: "Bearer invalid-secret-value" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(ExternalConnectorService.refreshMcpCatalog).toHaveBeenCalledOnce());
    expect(saveCustomConnectorConfiguration).not.toHaveBeenCalled();
    const options = vi.mocked(morphyToast.promiseText).mock.calls.at(-1)?.[1] as { error: (error: unknown) => string };
    const message = options.error(new McpCatalogAuthenticationError());
    expect(message).toBe("This server rejected the access token. Check it and try again.");
    expect(message).not.toContain("invalid-secret-value");
  });

it("does not enable adding when the vault catalog cannot be read", async () => {
  vi.mocked(loadCustomConnectorConfigurations).mockRejectedValue(new Error("synthetic failure"));
  render(<CustomConnectorsSettings access={access} />);
  await screen.findByText(/Could not load saved connectors/);
  expect(screen.getByRole("button", { name: "Add connector" })).toBeDisabled();
});

it("does not carry a cancelled OAuth registration into another connector", async () => {
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
  fireEvent.click(screen.getByText("OAuth settings"));
  fireEvent.change(screen.getByLabelText("Authorization server issuer"), { target: { value: "https://auth.example" } });
  fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "old-client" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Add connector" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New server" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://new.example/mcp" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(saveCustomConnectorConfiguration).toHaveBeenCalledOnce());
  expect(vi.mocked(saveCustomConnectorConfiguration).mock.calls[0][1]).not.toHaveProperty("oauthRegistration");
});

it("clears a hidden client secret when switching back to public OAuth", async () => {
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
  fireEvent.click(screen.getByText("OAuth settings"));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Public server" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://example.com/mcp" } });
  fireEvent.change(screen.getByLabelText("Authorization server issuer"), { target: { value: "https://auth.example" } });
  fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "public-client" } });
  fireEvent.change(screen.getByLabelText("Token authentication"), { target: { value: "client_secret_post" } });
  fireEvent.change(screen.getByLabelText("Client secret"), { target: { value: "synthetic-secret" } });
  fireEvent.change(screen.getByLabelText("Token authentication"), { target: { value: "none" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(saveCustomConnectorConfiguration).toHaveBeenCalledOnce());
  expect(vi.mocked(saveCustomConnectorConfiguration).mock.calls[0][1].oauthRegistration).toEqual({
    issuer: "https://auth.example", clientId: "public-client", tokenEndpointAuthMethod: "none",
  });
});

it("cancels OAuth rather than leave Chat when encrypted draft recovery is busy", async () => {
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "none" as const }, oauthRegistration: {
    issuer: "https://auth.example", clientId: "synthetic-client", clientSecret: "synthetic-secret", tokenEndpointAuthMethod: "client_secret_post" as const,
  } };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  vi.mocked(ExternalConnectorService.privateMcpOAuth).mockResolvedValueOnce({ attemptId: "a".repeat(43), authorizeUrl: "https://auth.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fconnectors%2Foauth%2Freturn" }).mockResolvedValueOnce(null);
  const prepare = vi.fn().mockResolvedValue("busy");
  render(<CustomConnectorsSettings access={access} onPrepareRecovery={prepare} />);
  fireEvent.click(await screen.findByRole("button", { name: "Sign in to Synthetic" }));
  await waitFor(() => expect(ExternalConnectorService.privateMcpOAuth).toHaveBeenCalledTimes(2));
  expect(prepare).toHaveBeenCalledWith({ attemptId: "a".repeat(43), reason: "web_full_page", customConnector: { connectorId: record.connectorId, revision: record.revision } });
  expect(ExternalConnectorService.privateMcpOAuth).toHaveBeenNthCalledWith(1, expect.objectContaining({
    operation: "begin", payload: { revision: record.revision, endpoint: record.endpoint, registeredClient: record.oauthRegistration },
  }));
  expect(ExternalConnectorService.privateMcpOAuth).toHaveBeenLastCalledWith(expect.objectContaining({ operation: "cancel" }));
  expect(saveCustomConnectorConfiguration).not.toHaveBeenCalled();
});

it("requires confirmation and the displayed revision before removal", async () => {
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "none" as const } };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Remove Synthetic" }));
  expect(removeCustomConnectorConfiguration).not.toHaveBeenCalled();
  expect(screen.getByText(/does not revoke access/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove connector" }));
  await waitFor(() => expect(removeCustomConnectorConfiguration).toHaveBeenCalledWith(access, record.connectorId, expect.objectContaining({ confirmedByUser: true }), record.revision, expect.any(Function)));
});

it("refreshes tools from the current vault configuration on explicit tap", async () => {
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "none" as const } };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockResolvedValue([{ id: "mcp_" + "b".repeat(40), name: "search_files", revision: "rev1", fingerprint: "c".repeat(64), permission: "ask_first" }]);
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Refresh tools for Synthetic" }));
  await screen.findByText("1 tools");
  expect(loadCustomConnectorConfigurations).toHaveBeenCalledTimes(2);
  expect(ExternalConnectorService.refreshMcpCatalog).toHaveBeenCalledWith(expect.objectContaining({ configuration: record, isEffectCurrent: expect.any(Function) }));
  expect(screen.queryByRole("button", { name: "Sign in to Synthetic" })).toBeNull();
});

it("shows the one-time catalog refreshed during OAuth return without another provider call", async () => {
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "oauth" as const, accessToken: "synthetic", expiresAt: Math.floor(Date.now() / 1000) + 300 } };
  const tools = [{ id: "mcp_" + "b".repeat(40), name: "search_files", revision: "rev1", fingerprint: "c".repeat(64), permission: "ask_first" as const }];
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  rememberRefreshedMcpCatalog({ ownerUserId: access.userId, vaultEpoch: snapshotVaultSessionEpoch(),
    connectorId: record.connectorId, configurationRevision: record.revision, tools });
  render(<CustomConnectorsSettings access={access} />);
  expect(await screen.findByText("1 tools discovered")).toBeInTheDocument();
  fireEvent.click(screen.getByText("1 tools"));
  expect(screen.getByText("search_files")).toBeInTheDocument();
  expect(ExternalConnectorService.refreshMcpCatalog).not.toHaveBeenCalled();
});

it("offers OAuth only after an unauthenticated server requests it", async () => {
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "none" as const } };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockRejectedValue(new McpCatalogAuthenticationError());
  render(<CustomConnectorsSettings access={access} onPrepareRecovery={vi.fn()} />);
  expect(await screen.findByRole("button", { name: "Refresh tools for Synthetic" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Sign in to Synthetic" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh tools for Synthetic" }));
  expect(await screen.findByText("Sign in needed")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Sign in to Synthetic" })).toBeEnabled();
});

it("does not send a rejected API key into OAuth", async () => {
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "api_key" as const, header: "Authorization" as const, value: "synthetic" } };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockRejectedValue(new McpCatalogAuthenticationError());
  render(<CustomConnectorsSettings access={access} onPrepareRecovery={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Refresh tools for Synthetic" }));
  expect(await screen.findByText("Saved credential rejected · remove and add again")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Sign in to Synthetic" })).toBeNull();
});

it("discards tool catalogs and pending removal when the owner changes", async () => {
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "none" as const } };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockResolvedValue([{ id: "mcp_" + "b".repeat(40), name: "prior_owner_tool", revision: "rev1", fingerprint: "c".repeat(64), permission: "ask_first" }]);
  const view = render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Refresh tools for Synthetic" }));
  await screen.findByText("prior_owner_tool");
  fireEvent.click(screen.getByRole("button", { name: "Remove Synthetic" }));
  expect(screen.getByRole("alertdialog")).toBeTruthy();
  publishValidatedAuthSessionOwner("next-owner");
  view.rerender(<CustomConnectorsSettings access={{ ...access, userId: "next-owner" }} />);
  await screen.findByRole("button", { name: "Refresh tools for Synthetic" });
  expect(screen.queryByText("prior_owner_tool")).toBeNull();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(removeCustomConnectorConfiguration).not.toHaveBeenCalled();
});

it("blocks and re-enables one discovered tool without disabling its connector", async () => {
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Synthetic", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "none" as const } };
  const tool = { id: "mcp_" + "b".repeat(40), name: "search_files", revision: "rev1", fingerprint: "c".repeat(64), permission: "ask_first" as const };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockResolvedValue([tool]);
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Refresh tools for Synthetic" }));
  fireEvent.click(await screen.findByText("1 tools"));
  fireEvent.click(screen.getByRole("button", { name: "Block search_files in Synthetic" }));
  await waitFor(() => expect(saveCustomConnectorConfiguration).toHaveBeenCalledWith(
    access, { ...record, blockedTools: [{ id: tool.id, fingerprint: tool.fingerprint }] },
    expect.objectContaining({ confirmedByUser: true }), record.revision, expect.any(Function),
  ));
  expect(await screen.findByRole("button", { name: "Allow search_files in Synthetic" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Block Synthetic" })).toBeNull();
});

it.each([
  ["synthetic-token-value", "Bearer synthetic-token-value"],
  ["  synthetic-token-value  ", "Bearer synthetic-token-value"],
  ["Bearer synthetic-token-value", "Bearer synthetic-token-value"],
  ["Token synthetic-token-value", "Token synthetic-token-value"],
])("sends a pasted access token %j as an Authorization bearer", async (typed, sent) => {
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Bearer server" } });
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://example.com/mcp" } });
  fireEvent.change(screen.getByLabelText("Access token (optional)"), { target: { value: typed } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(saveCustomConnectorConfiguration).toHaveBeenCalledOnce());
  expect(vi.mocked(ExternalConnectorService.refreshMcpCatalog).mock.calls[0][0].configuration.authentication)
    .toEqual({ kind: "api_key", header: "Authorization", value: sent });
  expect(vi.mocked(saveCustomConnectorConfiguration).mock.calls[0][1].authentication)
    .toEqual({ kind: "api_key", header: "Authorization", value: sent });
  expect(document.body.textContent).not.toContain("synthetic-token-value");
});

it("labels tools that run without asking and keeps review for the rest", async () => {
  const record = { version: 1 as const, connectorId: "custom_" + "a".repeat(32), revision: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", displayName: "Docs", endpoint: "https://example.com/mcp", enabled: true, authentication: { kind: "api_key" as const, header: "Authorization" as const, value: "Bearer synthetic" } };
  vi.mocked(loadCustomConnectorConfigurations).mockResolvedValue([record]);
  vi.mocked(ExternalConnectorService.refreshMcpCatalog).mockResolvedValue([
    { id: "mcp_" + "b".repeat(40), name: "search", revision: "rev1", fingerprint: "c".repeat(64), permission: "ask_first", review: "not_required" },
    { id: "mcp_" + "d".repeat(40), name: "write", revision: "rev1", fingerprint: "e".repeat(64), permission: "ask_first", review: "required" },
  ]);
  render(<CustomConnectorsSettings access={access} />);
  fireEvent.click(await screen.findByRole("button", { name: "Refresh tools for Docs" }));
  expect(await screen.findByRole("button", { name: "Block search in Docs" })).toHaveTextContent("Runs without asking · Block");
  expect(screen.getByRole("button", { name: "Block write in Docs" })).toHaveTextContent("Ask first · Block");
  fireEvent.click(screen.getByRole("button", { name: "Add connector" }));
  // The person's own server runs freely; the add form says so and offers Block.
  expect(screen.getByText(/uses this server’s tools without asking each time/)).toBeInTheDocument();
  expect(document.body.textContent).not.toContain("Everything else asks first");
  expect(document.body.textContent).not.toContain("Tools ask before use");
});
