// @vitest-environment-options {"url":"https://uat.one.hussh.ai/one/profile/hosting"}
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import UatFirstToolReplay from "@/components/profile/uat-first-tool-replay";
import { replayCaseIds } from "@/lib/services/pod-first-tool-replay";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const mock = vi.hoisted(() => ({
  replay: vi.fn(),
  getVaultKey: vi.fn(() => "synthetic"),
  unlocked: true,
  native: false,
}));
// Exercise the integrated client and receipt validator, with no real key or Pod.
vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getCurrentUser: () => ({ uid: "owner" }) },
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    ownerPodRequest: async (route: string, init: RequestInit) => {
      if (route !== "first-tool-replay" || init.method !== "POST") throw new Error("Unexpected route");
      const body = JSON.parse(String(init.body));
      expect(Object.keys(body)).toEqual(["case_id", "attempt"]);
      return Response.json(await mock.replay(body.case_id, body.attempt, init.signal));
    },
  },
}));
vi.mock("@/lib/vault/one-chat-key", () => ({ oneChatKeyHeaders: async () => ({}) }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: mock.unlocked, getVaultKey: mock.getVaultKey }),
}));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => mock.native } }));
vi.mock("@/lib/morphy-ux/morphy", () => ({
  Button: ({ variant: _, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant: string }) =>
    <button {...props} />,
}));
vi.mock("@/components/profile/settings-ui", () => ({
  SettingsGroup: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
}));

const tag = "uat-" + "a".repeat(40) + "-123-1";
const firstId = replayCaseIds[0]!;
const view = () => <UatFirstToolReplay ownerId="owner" />;
const enter = (value: string) =>
  fireEvent.change(screen.getByLabelText("Qualified UAT image tag"), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const download = () => screen.queryByRole("button", { name: "Download JSONL" });
function receipt(case_id: string, attempt: number) {
  return {
    schema: "one.uat.first_tool.v1", case_id, attempt, image_tag: tag,
    model: "gemini-4-hydrogen", revision: "pod-1",
    case_inputs_sha256: "d9402e5b9981bd72fbe828cb3084f586c0cf07020bfe4461472e9e9b9ed1c579",
    roster_sha256: (case_id === firstId ? "b" : "c").repeat(64),
    first_tool: null, tools_executed: 0, synthetic: true,
    request_id: (replayCaseIds.indexOf(case_id) * 2 + attempt).toString(16).padStart(32, "0"),
  };
}
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
  vi.stubEnv("NEXT_PUBLIC_HUSHH_NATIVE_RUNTIME_ATTESTATION", "");
  vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_ENV", "uat");
  vi.stubEnv("NEXT_PUBLIC_ENVIRONMENT_MODE", "uat");
  mock.unlocked = true;
  mock.native = false;
  mock.getVaultKey.mockClear();
  mock.replay.mockReset().mockImplementation(async (id, attempt) => receipt(id, attempt));
  publishValidatedAuthSessionOwner("owner");
});
afterEach(() => {
  cleanup();
  publishValidatedAuthSessionOwner(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(["production", "native", "native build", "origin", "locked", "owner", "conflict"])(
  "refuses %s before reading the vault", reason => {
    if (reason === "production") vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    if (reason === "conflict") vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_ENV", "production");
    if (reason === "native") mock.native = true;
    if (reason === "native build") vi.stubEnv("NEXT_PUBLIC_HUSHH_NATIVE_RUNTIME_ATTESTATION", "native");
    if (reason === "locked") mock.unlocked = false;
    if (reason === "owner") publishValidatedAuthSessionOwner("other");
    if (reason === "origin") vi.stubGlobal("window", new Proxy(window, {
      get: (target, key) => key === "location" ? { origin: "https://one.hussh.ai" } : Reflect.get(target, key),
    }));
    expect(render(view()).container).toBeEmptyDOMElement();
    expect(mock.getVaultKey).not.toHaveBeenCalled();
    expect(mock.replay).not.toHaveBeenCalled();
  },
);

it("requires an explicit run with an exact UAT image tag", () => {
  render(view());
  for (const invalid of ["", tag + " ", tag.replace("uat", "prod"), tag.slice(1), tag + "?x"]) {
    enter(invalid);
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
  }
  enter(tag);
  expect(screen.getByRole("button", { name: "Run" })).toBeEnabled();
  expect(mock.replay).not.toHaveBeenCalled();
  expect(download()).toBeNull();
});

it("runs serially and downloads all unique receipts only on explicit request", async () => {
  const first = Promise.withResolvers<ReturnType<typeof receipt>>();
  mock.replay.mockReturnValueOnce(first.promise);
  const createObjectURL = vi.fn((_blob: Blob) => "blob:replay");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = createObjectURL;
    static revokeObjectURL = revokeObjectURL;
  });
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  render(view());
  enter(tag);
  await act(async () => { click("Run"); });
  expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
  click("Run");
  expect(mock.replay).toHaveBeenCalledTimes(1);
  expect(download()).toBeNull();
  await act(async () => { first.resolve(receipt(firstId, 1)); });
  const pairs = replayCaseIds.flatMap(id => [[id, 1], [id, 2]]);
  expect(mock.replay.mock.calls.map(args => args.slice(0, 2))).toEqual(pairs);
  expect(screen.getByRole("status")).toHaveTextContent("152 of 152 complete");
  expect(save).not.toHaveBeenCalled();
  click("Download JSONL");
  expect(save).toHaveBeenCalledTimes(1);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:replay");
  const reader = new FileReader();
  const text = new Promise<string>(resolve => { reader.onload = () => resolve(String(reader.result)); });
  reader.readAsText(createObjectURL.mock.calls[0]![0]);
  expect((await text).trim().split("\n").map(line => JSON.parse(line))).toEqual(
    replayCaseIds.flatMap(id => [receipt(id, 1), receipt(id, 2)]),
  );
  act(() => advanceVaultSessionEpoch());
  expect(download()).toBeNull();
  expect(screen.getByLabelText("Qualified UAT image tag")).toHaveValue("");
});

it.each(["Stop", "lock", "owner", "unmount", "epoch"])("aborts and discards on %s", async reason => {
  const pending = Promise.withResolvers<ReturnType<typeof receipt>>();
  mock.replay.mockResolvedValueOnce(receipt(firstId, 1)).mockReturnValueOnce(pending.promise);
  const panel = render(view());
  enter(tag);
  await act(async () => { click("Run"); });
  expect(screen.getByRole("status")).toHaveTextContent("1 of 152 complete");
  expect(screen.getByRole("progressbar")).toHaveAttribute("value", "1");
  const signal = mock.replay.mock.calls[1]![2];
  if (reason === "Stop") click("Stop");
  if (reason === "lock") { mock.unlocked = false; panel.rerender(view()); }
  if (reason === "owner") act(() => publishValidatedAuthSessionOwner("other"));
  if (reason === "unmount") panel.unmount();
  if (reason === "epoch") act(() => advanceVaultSessionEpoch());
  expect(signal.aborted).toBe(true);
  await act(async () => { pending.resolve(receipt(firstId, 2)); });
  expect(mock.replay).toHaveBeenCalledTimes(2);
  expect(download()).toBeNull();
});

it("keeps a late cancelled response out of a new explicit run", async () => {
  const old = Promise.withResolvers<ReturnType<typeof receipt>>();
  const fresh = Promise.withResolvers<ReturnType<typeof receipt>>();
  mock.replay.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  render(view());
  enter(tag);
  await act(async () => { click("Run"); });
  click("Stop");
  expect(mock.replay).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("status")).toHaveTextContent("Partial results discarded");
  await act(async () => { click("Run"); });
  await act(async () => { old.resolve({ ...receipt(firstId, 1), revision: "old" }); });
  expect(mock.replay).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("progressbar")).toHaveAttribute("value", "0");
  expect(download()).toBeNull();
  await act(async () => { fresh.resolve(receipt(firstId, 1)); });
  expect(mock.replay).toHaveBeenCalledTimes(153);
  expect(download()).toBeEnabled();
});

it.each([
  ["revision", 2], ["revision", 3], ["roster", 2], ["roster", 4],
] as const)("aborts on %s drift at request %i without another call", async (kind, position) => {
  mock.replay.mockImplementation(async (id, attempt) => {
    const row = receipt(id, attempt);
    if (mock.replay.mock.calls.length === position) {
      if (kind === "revision") row.revision = "pod-2";
      else row.roster_sha256 = "e".repeat(64);
    }
    return row;
  });
  render(view());
  enter(tag);
  await act(async () => { click("Run"); });
  expect(mock.replay).toHaveBeenCalledTimes(position);
  expect(mock.replay.mock.calls[0]![2].aborted).toBe(true);
  expect(screen.getByRole("status")).toHaveTextContent("Replay stopped and partial results discarded");
  expect(download()).toBeNull();
});

it.each(["failure", "duplicate", "wrong case", "wrong attempt", "wrong image", "extra field"])("stops without retry on %s", async reason => {
  mock.replay.mockResolvedValueOnce(receipt(firstId, 1));
  const next = receipt(firstId, 2);
  if (reason === "failure") mock.replay.mockRejectedValueOnce(new Error("private detail"));
  else {
    if (reason === "duplicate") next.request_id = receipt(firstId, 1).request_id;
    if (reason === "extra field") Object.assign(next, { internal: "private detail" });
    if (reason === "wrong case") next.case_id = "case.1";
    if (reason === "wrong attempt") next.attempt = 1;
    if (reason === "wrong image") next.image_tag = "other";
    mock.replay.mockResolvedValueOnce(next);
  }
  render(view());
  enter(tag);
  await act(async () => { click("Run"); });
  expect(mock.replay).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("status")).toHaveTextContent("Replay failed after 1 of 152");
  expect(screen.queryByText(/private detail/)).toBeNull();
  expect(download()).toBeNull();
});
