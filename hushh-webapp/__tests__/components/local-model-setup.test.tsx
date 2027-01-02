import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocalModelSetup } from "@/components/local-one/local-model-setup";
import type { LocalModel } from "@/lib/desktop/models";

const GB = 1e9;
const download = vi.fn();
const renew = vi.fn();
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

const show = (models: LocalModel[], stale = false) =>
  render(
    <LocalModelSetup
      status={{
        computer: { memoryBytes: 16 * 2 ** 30, freeDiskBytes: 20 * GB, graphics: null },
        models,
        stale,
        selectedId: null,
        engine: { state: "off", processor: null },
      }}
    />,
  );
const radio = (name: string) => screen.getByRole("radio", { name: new RegExp(name), hidden: true }) as HTMLInputElement;
const underMore = (name: string) => radio(name).closest("details") !== null;

describe("choosing a model", () => {
  beforeEach(() => Object.assign(window, { __HUSHH_DESKTOP__: { models: { download, renew } } }));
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

  it("asks for a newer list when it opens, and again when the person wants to", () => {
    renew.mockClear();
    show([], true);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(screen.getByText("The model list is out of date")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(renew).toHaveBeenCalledTimes(2);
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

  it("says why the model can't change during a reply", async () => {
    Object.assign(window, { __HUSHH_DESKTOP__: { models: { renew, select: vi.fn().mockRejectedValue(new Error("AGENT_BUSY")) } } });
    show([model("Best", { fit: "recommended", state: "ready" })]);
    fireEvent.click(screen.getByRole("button", { name: "Use this model" }));
    expect(await screen.findByText("Finish or stop the current reply before changing models.")).toBeTruthy();
  });

  it("keeps a stopped download in sight", () => {
    show([model("Best", { fit: "recommended" }), model("Half", { receivedBytes: 3 * GB })]);
    expect(underMore("Half")).toBe(false);
  });
});
