import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocalStart } from "@/components/local-one/local-start";
import { LocalModelSetup } from "@/components/local-one/local-model-setup";
import type { LocalModel } from "@/lib/desktop/models";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/" }));
vi.mock("@/components/onboarding/agent-one-intro", () => ({
  AgentOneOnboardingFlow: ({ onFinish }: { onFinish: () => void }) => <button onClick={onFinish}>Next</button>,
}));

const GB = 1e9;
const download = vi.fn();
const model = (id: string, more: Partial<LocalModel> = {}): LocalModel => ({
  id,
  displayName: id,
  license: "Apache-2.0",
  summary: "Everyday answers",
  bytes: 7 * GB,
  needsMemoryBytes: 10 * 2 ** 30,
  tested: true,
  speed: "good",
  closeApps: false,
  fit: "fits",
  state: "not_downloaded",
  receivedBytes: 0,
  ...more,
});

const show = (models: LocalModel[]) =>
  render(
    <LocalModelSetup
      status={{
        computer: { memoryBytes: 16 * 2 ** 30, freeDiskBytes: 20 * GB, graphics: null },
        models,
        selectedId: null,
        engine: { state: "off", processor: null },
      }}
    />,
  );
const radio = (name: string) => screen.getByRole("radio", { name: new RegExp(name), hidden: true }) as HTMLInputElement;
const underMore = (name: string) => radio(name).closest("details") !== null;

describe("choosing a model", () => {
  beforeEach(() => Object.assign(window, { __HUSHH_DESKTOP__: { models: { download } } }));
  afterEach(() => Reflect.deleteProperty(window, "__HUSHH_DESKTOP__"));

  it("shows the recommended model first and any number of others under More models", () => {
    show([
      model("Best", { fit: "recommended" }),
      ...Array.from({ length: 8 }, (_, index) => model(`Other${index}`)),
      model("Huge", { fit: "too_large", needsMemoryBytes: 48 * 2 ** 30 }),
    ]);
    expect(radio("Best").checked).toBe(true);
    expect(underMore("Best")).toBe(false);
    expect(screen.getByText(/More models \(9\)/)).toBeTruthy();
    expect(underMore("Other7")).toBe(true);
    expect(radio("Huge").disabled).toBe(true);
    expect(screen.getByText("Too large here. It needs 48 GB of memory.")).toBeTruthy();
  });

  it("downloads the model that was picked under More models", () => {
    show([model("Best", { fit: "recommended" }), model("Other", { bytes: 9 * GB, tested: false })]);
    expect(screen.getByText("Not fully tested with One yet.")).toBeTruthy();
    fireEvent.click(radio("Other"));
    expect(screen.getByText("Other picked")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Download 9 GB" }));
    expect(download).toHaveBeenCalledWith("Other");
  });

  it("calls nothing best or fast when the app doesn't", () => {
    show([model("Light", { speed: "slow" })]);
    expect(screen.queryByText(/Best for this computer|Fast/)).toBeNull();
    expect(screen.getByText("Answers slowly on this computer.")).toBeTruthy();
  });

  it("says why when nothing fits, and offers no download", () => {
    show([model("Huge", { fit: "too_large" }), model("Full", { fit: "no_disk_space", bytes: 25 * GB })]);
    expect(screen.getByText("Not enough space")).toBeTruthy();
    expect(screen.getByText("Free up 5 GB to download it.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Download/ })).toBeNull();
  });

  it("keeps a stopped download in sight", () => {
    show([model("Best", { fit: "recommended" }), model("Half", { receivedBytes: 3 * GB })]);
    expect(underMore("Half")).toBe(false);
  });
});

describe("a Mac with an Intel chip", () => {
  const sentence = /Local models aren’t available on Macs with an Intel chip\./;
  afterEach(() => Reflect.deleteProperty(window, "__HUSHH_DESKTOP__"));

  it("offers no models, only the way to sign in", () => {
    Object.assign(window, { __HUSHH_DESKTOP__: { platform: "macos" } });
    const onSignIn = vi.fn();
    render(<LocalModelSetup status="missing" onSignIn={onSignIn} />);
    expect(screen.getByText(sentence)).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to your One account" }));
    expect(onSignIn).toHaveBeenCalledOnce();
  });

  it("doesn't offer to start on this computer", () => {
    Object.assign(window, { __HUSHH_DESKTOP__: { platform: "macos" } });
    render(<LocalStart />);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText(sentence)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start Local" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to your One account" }));
    expect(push).toHaveBeenCalledWith("/login");
  });

  it.each([
    ["windows", undefined],
    ["linux", undefined],
    ["macos", {}],
  ])("says nothing of the kind on %s", (platform, models) => {
    Object.assign(window, { __HUSHH_DESKTOP__: { platform, models } });
    render(<LocalModelSetup status="missing" />);
    expect(screen.queryByText(sentence)).toBeNull();
  });
});
